// SilicTS C and C++ reference checks for the board kit. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeSession, parseCapture, renderReport } from '../tools/board-kit-analysis.mjs';
import { sha256, validateSource } from '../tools/board-kit-images.mjs';
import { analyze, plan, readReferences } from '../tools/board-kit.mjs';
import { analyzeReference, readReference, referenceFloors, referenceJobs, referenceSuites } from '../tools/board-kit-references.mjs';
import { checkReferenceCommand, referenceFlags, referenceSources } from '../tools/reference-firmware.mjs';

// `cycles` maps a case to its printed value. The main suite prints values
// above its empty loop, which the analysis adds back.
function capture(suite, variant, cycles) {
	const { cases, forced = [], roundTime } = referenceSuites[suite], lines = ['ESP-ROM:esp32s3', 'REFERENCE ' + suite + ' ' + variant];
	for (let round = 1; round <= 27; round++) {
		for (const key of [...cases, ...forced]) lines.push('BENCH ' + round + ' ' + key + ' ' + cycles(key) / 240, 'CYC ' + round + ' ' + key + ' ' + cycles(key));
		if (roundTime) lines.push('BENCH ' + round + ' round-ms 5');
		lines.push('ROUNDEND ' + round);
	}
	return lines.join('\r\n') + '\r\n';
}

function program(suite, us) {
	const lines = [];
	for (let round = 1; round <= 27; round++) for (const key of [...referenceSuites[suite].cases, ...suite === 'async' ? [] : ['round-ms']])
		lines.push('console.log: BENCH ' + round + ' ' + key + ' ' + us(key));
	return parseCapture(lines.join('\n'), { name: suite });
}

test('a board reference needs its label, exact rows, cycles and 27 rounds', () => {
	const text = capture('async', 'cpp-int', () => 240);
	const run = analyzeReference(text, 'async-cpp-int');
	assert.equal(run.cases['async-steady-us'].cycles, 240);
	assert.throws(() => analyzeReference(text, 'async-cpp-double'), /instead of REFERENCE async cpp-double/);
	for (const [from, to] of [['CYC 4 async-short-us 240\r\n', ''], ['ROUNDEND 27', ''], ['ROUNDEND 9', 'ROUNDEND 10'],
		['BENCH 5 async-first-us', 'BENCH 5 other'], ['REFERENCE async cpp-int\r\n', ''], ['ROUNDEND 27', 'ROUNDEND 27\r\nBENCH 28 async-first-us 1'],
		['ROUNDEND 3', 'Reference result differs in async-short-us\r\nabort() was called at PC 0x0\r\nROUNDEND 3']])
		assert.throws(() => analyzeReference(text.replace(from, to), 'async-cpp-int'), undefined, from);
	assert.throws(() => readReference(text.replaceAll(/CYC .*\r\n/g, ''), 'async', 'cpp-int'), /CYC/);
	assert.throws(() => analyzeReference(text, 'async-rust'), /Unknown reference/);
	// The JSON messages have a C port only.
	assert.deepEqual(referenceJobs(['json']).map(job => job.reference), ['json-c']);
	assert.throws(() => analyzeReference(text, 'json-cpp-int'), /Unknown reference/);
});

test('references fill the floor columns and keep forced rows out of every ratio', () => {
	const inclusive = new Set(['empty-loop', 'empty-loop+forced', 'array-map-inclusive', 'byte-scan', 'stepped-int16-sum', 'pcm-level']);
	const cycles = key => key.startsWith('empty-loop') ? 10 : inclusive.has(key) ? 100 : 50;
	const main = analyzeReference(capture('main', 'c', cycles), 'main-c');
	assert.equal(main.cases['direct-call'].cycles, 60);
	assert.equal(main.cases['json-parse+forced'].cycles, 60);
	const hoisted = new Set(referenceSuites.main.hoisted);
	const silicts = program('main', key => key === 'round-ms' ? 9 : hoisted.has(key) ? 0 : 0.5);
	const slow = program('async', () => 2);
	const references = referenceFloors({ 'main-c': main, 'async-c': analyzeReference(capture('async', 'c', () => 48), 'async-c') },
		{ main: [silicts], async: [slow] });
	assert.equal(references.floors.c['main:empty-loop'], 10);
	assert.equal(Object.keys(references.floors.c).length, 28);
	assert.equal(Object.keys(references.floors.c).some(key => key.includes('forced') || key.includes('round-ms')), false);
	assert.deepEqual(references.forced.main['map-get+forced'], { c: 60 });

	const report = analyzeSession({ suites: [{ name: 'main' }, { name: 'async' }], ...references },
		{ main: [silicts, silicts], async: [slow, slow] });
	report.references = { ids: ['main-c', 'async-c'], sameSession: true, commits: { control: 'b'.repeat(40), candidate: 'a'.repeat(40) }, ...references };
	const row = report.suites[0].cases['direct-call'];
	assert.equal(row.floors.c.candidate, 240 / 60);
	assert.equal(report.suites[1].cases['async-steady-us'].floors.c.candidate, 10);
	// The reference replaces all three historical estimates.
	assert.deepEqual(report.roadmap.historical, []);
	assert.deepEqual(report.roadmap.referenced.map(item => item.case), ['byte-scan', 'stepped-int16-sum', 'pcm-level']);
	const text = renderReport(report);
	assert.match(text, /ran in this session/);
	// A lower bound keeps its ratios and gives no mean.
	assert.equal(report.suites[1].floors.c, undefined);
	assert.match(text, /references of async:async-first-us, async:async-short-us, async:async-steady-us are \*\*report only\*\*/);
	assert.match(text, /\| async-steady-us \|.*\| 10 \|.*reference is a lower bound \|/);
	assert.match(text, /as it did at commit 2b8ab33db\. These images are b{9} and a{9}\./);
	assert.match(text, /\| json-parse \| 120 \| 120 \| 60 \|/);
	assert.match(text, /No case costs more than half of the repeated work/);
	// Seven nearly empty rows count in the first mean only.
	assert.deepEqual([report.suites[0].floors.c.count, report.suites[0].floors.c.working.count], [25, 18]);
	assert.match(text, /c ratios for 25 cases .* Without the hoisted cases, whose loops are nearly empty, .* for 18\./);
	assert.match(text, /Comparisons with measured C/);
	assert.doesNotMatch(text, /Historical C estimate/);
	assert.match(renderReport({ ...report, references: { ...report.references, sameSession: false } }), /outside this session/);
});

test('the async iterator of the extended suite is report only as well', () => {
	const extended = program('extended', key => key === 'async-for-await' ? 50 : 1);
	const references = referenceFloors({ 'extended-c': analyzeReference(capture('extended', 'c', () => 60), 'extended-c') }, { extended: [extended] });
	const report = analyzeSession({ suites: [{ name: 'extended' }], ...references }, { extended: [extended, extended] });
	const [suite] = report.suites;
	assert.equal(suite.cases['async-for-await'].floors.c.candidate, 200);
	assert.equal(suite.floors.c.count, referenceSuites.extended.cases.length - 1);
	assert.ok(Math.abs(suite.floors.c.candidate - 4) < 1e-9);
});

test('a hoisted case that one image repeats loses its ratio and is named', () => {
	// The forced rows cost 200 cycles above their empty loop, and a field read costs three.
	const cost = { 'class-field-read+forced': 3, 'object-field-read+forced': 3 };
	const capture1 = analyzeReference(capture('main', 'c', key => key.startsWith('empty-loop') ? 10 :
		cost[key] ?? (key.endsWith('+forced') ? 200 : 1)), 'main-c');
	const run = costs => program('main', key => (key === 'empty-loop' ? 11 : costs[key] ?? 0) / 240);
	const hoisted = { 'class-field-read': 1.9, 'json-parse': 95, 'object-field-read': -2 };
	const control = run(hoisted);
	const compare = candidate => referenceFloors({ 'main-c': capture1 }, { main: [control, candidate, candidate, control] });
	assert.deepEqual(compare(run(hoisted)).unhoisted, []);
	const references = compare(run({ ...hoisted, 'class-field-read': 3, 'json-parse': 150 }));
	assert.deepEqual(references.unhoisted, ['main:class-field-read', 'main:json-parse']);
	assert.equal(Object.keys(references.floors.c).length, 23);
	const report = analyzeSession({ suites: [{ name: 'main' }], ...references }, { main: [control, control] });
	report.references = { ids: ['main-c'], sameSession: true, ...references };
	assert.equal(report.suites[0].cases['json-parse'].floors.c, undefined);
	assert.deepEqual([report.suites[0].floors.c.count, report.suites[0].floors.c.working.count], [23, 18]);
	assert.match(renderReport(report), /\*\*SilicTS repeats the work of class-field-read, json-parse in at least one image\.\*\*/);

	// Without an empty loop in the suite the report must not claim a check.
	const extended = program('extended', () => 1);
	const other = referenceFloors({ 'extended-c': analyzeReference(capture('extended', 'c', () => 60), 'extended-c') }, { extended: [extended] });
	const second = analyzeSession({ suites: [{ name: 'extended' }], ...other }, { extended: [extended, extended] });
	assert.match(renderReport({ ...second, references: { ids: ['extended-c'], sameSession: true, ...other } }), /these times cannot confirm the assumption/);
});

test('a reference with another case set is refused', () => {
	const run = analyzeReference(capture('async', 'c', () => 1), 'async-c');
	const missing = program('async', () => 1), extra = program('async', () => 1);
	delete missing.cases['async-short-us'];
	extra.cases['async-new'] = extra.cases['async-short-us'];
	for (const suite of [missing, extra]) assert.throws(() => referenceFloors({ 'async-c': run }, { async: [suite] }), /different case set/);
	assert.throws(() => referenceFloors({ 'async-c': run }, {}), /No SilicTS run/);
});

test('planned references are uninstrumented candidate images and need their SilicTS counterpart', () => {
	const commit = 'a'.repeat(40);
	const suite = name => ({ name, source: 'examples/benchmark/src/' + name + '.ts', rounds: [2, 26], final: 'BENCH 27 round-ms', timeoutSec: 300 });
	const config = { wave: 10, freeze: 'references', board: { profile: 'ES3C28P', port: 'COM46' },
		commits: { control: 'b'.repeat(40), candidate: commit }, suites: [suite('main')], references: ['main'] };
	const { images, probes } = plan(config);
	assert.deepEqual(probes.map(job => job.reference), ['main-c', 'main-cpp-int', 'main-cpp-double']);
	assert.deepEqual(images.get('reference-main-cpp-double'), { name: 'reference-main-cpp-double', commit, target: 'ES3C28P',
		source: 'examples/benchmark/floors/main.cpp', reference: 'main-cpp-double' });
	assert.ok(probes.every(job => job.capture.final === 'ROUNDEND 27' && job.capture.cases.length === 33));
	assert.throws(() => plan({ ...config, references: ['async'] }), /matching SilicTS suite/);
	assert.throws(() => plan({ ...config, references: ['main', 'main'] }), /unique/);
	assert.throws(() => plan({ ...config, references: ['numeric'] }), /Unknown reference/);
	assert.throws(() => plan({ ...config, board: { profile: 'uvm-esp32s3-reference', port: 'COM8' } }), /ES3C28P/);
	assert.throws(() => referenceJobs('main'), /unique/);
	assert.throws(() => validateSource('examples/benchmark/floors/main.c'), /Unsupported/);
	assert.throws(() => validateSource('examples/benchmark/floors/main.c', 'main-cpp-int'), /disagree/);
});

test('reference images record the effective compiler flags and every included source', async () => {
	assert.deepEqual(referenceFlags('main', 'c').slice(0, 4), ['-std=gnu11', '-O2', '-fwrapv', '-ffp-contract=off']);
	const flags = referenceFlags('extended', 'cpp-double');
	const command = extra => 'g++ -Os -std=gnu++2b -I"a b" ' + flags.join(' ') + ' ' + extra + ' -c extended.cpp';
	checkReferenceCommand(command(''), flags);
	for (const extra of ['-Os', '-O3', '-std=gnu++2b', '-ffast-math', '-fno-wrapv', '-ffp-contract=fast'])
		assert.throws(() => checkReferenceCommand(command(extra), flags), /disagrees/, extra);
	assert.throws(() => checkReferenceCommand(command(''), referenceFlags('extended', 'cpp-int')), /disagrees/);
	assert.deepEqual(Object.keys(await referenceSources('extended', 'c')),
		['device.inc', 'extended.c', 'extended.inc', 'floor.h', 'json.inc', 'label.h', 'reference_main.c', 'turns.inc']);
	const upload = readFileSync(new URL('../tools/upload-firmware.mjs', import.meta.url), 'utf8');
	assert.match(upload, /'reference-firmware\.mjs', 'verifyReference'/);
});

// One complete synthetic session. No image or device exists for it.
function session(t, references, extra, suites = []) {
	const dir = mkdtempSync(join(tmpdir(), 'silicts-references-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = { wave: 10, freeze: 'references', board: { profile: 'ES3C28P', port: 'COM46' }, references,
		commits: { control: 'b'.repeat(40), candidate: 'a'.repeat(40) }, controls: ['dispatch'],
		workloads: [{ name: 'timers', source: 'examples/timers/src/main.ts', durationSec: 30, profileIntervalMs: 1000 }],
		suites: [{ name: 'async', source: 'examples/benchmark/src/async.ts', rounds: [2, 26],
			final: 'BENCH 27 async-steady-us', timeoutSec: 300 }, ...suites], ...extra };
	const { images, batches, probes, workloads: [work] } = plan(config);
	const seal = { config: sha256(JSON.stringify(config)), restored: true, images: {},
		drift: { historical: { passed: true }, repeat: { passed: true } } };
	function record(id, name, bytes, extra) {
		const file = id + '.bin', binary = sha256(name);
		seal.images[name] = { binary, spec: images.get(name), ...extra };
		writeFileSync(join(dir, file), bytes);
		writeFileSync(join(dir, id + '.json'), JSON.stringify({ name, file, binary, sha256: sha256(bytes), commit: images.get(name).commit }));
	}
	const suite = (name, us) => Array.from({ length: 27 }, (_, i) => referenceSuites[name].cases.map(key =>
		'BENCH ' + (i + 1) + ' ' + key + ' ' + us).join('\n')).join('\n') + '\n';
	for (const batch of batches) for (const [i, name] of batch.images.entries())
		record(batch.name + '-' + i, name, suite(batch.name, i === 0 || i === 3 ? 4 : 2));
	const memory = (free, largest) => 'console.info: Physical memory bytes: internal_free=' + free + ' largest=' + largest +
		' minimum=' + free + ' psram_free=900 main_stack_min_free=70\n';
	const touch = bytes => 'console.info: Touch worker minimum_free_stack_bytes=' + bytes + '\n';
	record('timers-0', work.images[0], memory(500, 300) + memory(480, 280), { applicationBytes: 1000 });
	record('timers-1', work.images[1], memory(510, 310) + touch(1200) + memory(490, 290) + touch(1184), { applicationBytes: 900 });
	for (const job of probes) record(job.id, job.name, job.reference?.startsWith('async') ?
		capture('async', job.reference.slice('async-'.length), () => 48) : dispatch(job.reference));
	writeFileSync(join(dir, 'session.json'), JSON.stringify(seal));
	return { config, dir };
}

function dispatch(reference) {
	const label = reference ? 'REFERENCE dispatch ' + reference.slice('dispatch-'.length) + '\n' : '';
	return label + Array.from({ length: 27 }, (_, i) => ['message-dispatch-if', 'message-dispatch-switch'].map(key =>
		'BENCH ' + (i + 1) + ' ' + key + ' 1\n' + (reference ? 'CYC ' + (i + 1) + ' ' + key + ' 60\n' : '') +
		'CHECK ' + (i + 1) + ' ' + key + ' 31968\n').join('') + 'ROUNDEND ' + (i + 1) + '\n').join('');
}

test('a control reference needs exactly one label of its own variant', () => {
	const text = dispatch('dispatch-cpp-double');
	assert.equal(analyzeReference(text, 'dispatch-cpp-double').cases['message-dispatch-if'].cycles, 60);
	assert.throws(() => analyzeReference(text, 'dispatch-c'), /another reference/);
	const label = text.slice(0, text.indexOf('\n') + 1);
	// Without its first line the capture fits every variant.
	for (const bad of [text.slice(label.length), label + text, text.replace(label, 'REFERENCE dispatch\n')])
		for (const id of ['dispatch-c', 'dispatch-cpp-double']) assert.throws(() => analyzeReference(bad, id), /label/);
});

test('a session fills suite and control columns from its own references', t => {
	const { config, dir } = session(t, ['async', 'dispatch']);
	const report = analyze(config, dir);
	assert.equal(report.references.sameSession, true);
	assert.deepEqual(report.references.ids, ['async-c', 'async-cpp-int', 'async-cpp-double', 'dispatch-c', 'dispatch-cpp-int', 'dispatch-cpp-double']);
	for (const column of ['c', 'cppInt', 'cppDouble'])
		assert.deepEqual(report.suites[0].cases['async-first-us'].floors[column], { control: 20, candidate: 10 });
	assert.deepEqual({ ...report.workloads }, { timers: { applicationBytes: { control: 1000, candidate: 900 } } });
	assert.equal(report.workloadMemory.timers.control.minTouchStackFree, null);
	assert.deepEqual(report.workloadMemory.timers.candidate, { samples: 2, minInternalFree: 490, minStackFree: 70,
		minSampledPsramFree: 900, finalInternalFree: 490, minSampledLargestBlock: 290,
		minTouchStackFree: 1184 });
	const text = renderReport(report);
	assert.match(text, /\| dispatch \| message-dispatch-if \| 1 \| 4 \| 4 \| 4 \|/);
	assert.match(text, /^\| timers \| 1000 → 900 \|$/m);
	assert.match(text, /\| 280 → 290 \| — → 1184 \|$/m);
	// An image frozen by an older kit has no size. That is no measurement of zero or none.
	const file = join(dir, 'session.json'), seal = JSON.parse(readFileSync(file, 'utf8'));
	delete seal.images['work-timers-control'].applicationBytes;
	writeFileSync(file, JSON.stringify(seal));
	assert.match(renderReport(analyze(config, dir)), /^\| timers \| not recorded → 900 \|$/m);
	assert.throws(() => analyze(config, dir, {}), /already has its own/);
});

test('a column never mixes these references with configured values', t => {
	const extended = { name: 'extended', source: 'examples/benchmark/src/extended.ts', rounds: [2, 26],
		final: 'BENCH 27 async-for-await', timeoutSec: 300 };
	const floors = { c: { 'extended:map-set-8': 100 }, cppTyped: { 'extended:map-set-8': 96 }, cppInt: {} };
	const { config, dir } = session(t, [], { floors }, [extended]), folder = join(dir, 'captures');
	const before = analyze(config, dir);
	assert.deepEqual(before.configuredFloors, { used: ['c', 'cppTyped'], replaced: [] });
	assert.equal(before.suites[1].cases['map-set-8'].floors.c.candidate, 4.8);
	assert.match(renderReport(before), /Configured columns C, Same types hold values from earlier runs/);

	// This capture fills the C column of async only. The older extended value must go.
	mkdirSync(folder);
	writeFileSync(join(folder, 'async-c.log'), capture('async', 'c', () => 48));
	const report = analyze(config, dir, readReferences(folder));
	assert.deepEqual(report.configuredFloors, { used: ['cppTyped'], replaced: ['c'] });
	assert.equal(report.suites[0].cases['async-short-us'].floors.c.candidate, 10);
	assert.equal(report.suites[1].floors.c, undefined);
	assert.equal(report.suites[1].cases['map-set-8'].floors.cppTyped.candidate, 5);
	const text = renderReport(report);
	assert.match(text, /Configured columns Same types hold/);
	assert.match(text, /below fill C\. The configured values of these columns were ignored/);
});

test('captures from outside a session are read by image name and labelled', t => {
	const { config, dir } = session(t, []), folder = join(dir, 'captures');
	mkdirSync(folder);
	assert.throws(() => readReferences(folder), /No reference captures/);
	writeFileSync(join(folder, 'async-c.log'), capture('async', 'c', () => 48));
	writeFileSync(join(folder, 'dispatch-cpp-int.bin'), dispatch('dispatch-cpp-int'));
	writeFileSync(join(folder, 'notes.txt'), 'ignored');
	const report = analyze(config, dir, readReferences(folder));
	assert.deepEqual(report.references.ids, ['async-c', 'dispatch-cpp-int']);
	assert.equal(report.references.sameSession, false);
	assert.equal(report.suites[0].cases['async-first-us'].floors.c.candidate, 10);
	assert.match(renderReport(report), /outside this session/);
	assert.equal(analyze(config, dir).references, undefined);
	writeFileSync(join(folder, 'async-c.bin'), capture('async', 'c', () => 48));
	assert.throws(() => readReferences(folder), /Repeated/);
	rmSync(join(folder, 'async-c.bin'));
	writeFileSync(join(folder, 'dispatch-c.log'), dispatch('dispatch-c').replace('31968', '31967'));
	assert.throws(() => readReferences(folder), /Inconsistent/);
});
