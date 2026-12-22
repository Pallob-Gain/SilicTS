// SilicTS offline board timing checks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCapture, compareSuite, checkDrift, analyzeSession, attributeCase,
	asyncPlacementEvidence, renderReport } from '../tools/board-kit-analysis.mjs';

function capture(sample) {
	const records = ['rst:0x1'];
	for (let round = 1; round <= 26; ++round) {
		const row = typeof sample === 'function' ? sample(round) : sample;
		for (const [name, value] of Object.entries(row)) {
			const [us, cycles] = Array.isArray(value) ? value : [value];
			records.push('console.log: BENCH ' + round + ' ' + name + ' ' + us);
			if (cycles !== undefined) records.push('CYC ' + round + ' ' + name + ' ' + cycles);
		}
	}
	return records.join('\r\n') + '\r\n';
}
const main = { name: 'main', final: 'BENCH 26 round-ms' };
const extended = { name: 'extended' };
const asyncSuite = { name: 'async' };
const readings = (x, y = 1) => capture({ slow: x, fast: y, 'round-ms': 4 });
const abba = (a, b) => [a, b, b, a];

test('restore timing and CYC offsets within each round, then measure 2–26 including jitter', () => {
	const input = capture(n => ({ 'empty-loop': [n, n * 2], read: [n <= 10 ? 30 : 2, n <= 10 ? 60 : 4],
		'byte-scan': [1, 2], 'array-map-inclusive': [3, 4], 'round-ms': n }));
	const { cases } = parseCapture(Buffer.from(input), main);
	assert.deepEqual(cases.read, { median: 2, inclusive: 25, cycles: 50, p10: 15, p90: 38, round1: 31 });
	assert.equal(cases['empty-loop'].inclusive, 14);
	assert.equal(cases['byte-scan'].cycles, 2);
	assert.equal(cases['array-map-inclusive'].inclusive, 3);
	assert.equal(cases['round-ms'].cycles, null);
	const clock = parseCapture(capture({ 'empty-loop': 0.4, read: -0.1, 'round-ms': 1 }), main).cases.read;
	assert.ok(Math.abs(clock.cycles - 72) < 1e-9);
});

test('reject faults, resets after startup, gaps and corrupt captures', () => {
	const ok = capture({ r: [1, 240], other: [2, 480] });
	for (const corrupt of ['task_wdt', 'Guru Meditation', 'abort()', 'rst:0x2', 'cpu_start: Pro cpu start',
		'BENCH 2 r 4', 'CYC 2 r 240', 'BENCH 3 invalid NaN', 'BENCH 26 r 1e999'])
		assert.throws(() => parseCapture(ok + corrupt, extended));
	for (const missing of ['BENCH 1 r', 'BENCH 5 other', 'CYC 5 other'])
		assert.throws(() => parseCapture(ok.replace(missing, 'ignored'), extended), /Missing/);
	assert.throws(() => parseCapture(ok, { ...extended, final: 'BENCH 27 r' }), /marker/);
	assert.throws(() => parseCapture(ok, { ...extended, rounds: [2, 24] }), /25 timed/);
	assert.throws(() => parseCapture(ok, { ...extended, cases: ['absent'] }), /Missing/);
	assert.throws(() => parseCapture(capture({ extra: 'n/a' }), extended), /Missing/);
	assert.deepEqual(parseCapture(capture({ other: 1, 'async-native-rt-us': 'n/a' }), extended).unmeasured,
		['async-native-rt-us']);
});

test('pair both orders, separate first use and never hide a repeated regression in the mean', () => {
	const a = readings(4), b = readings(5, 0.25);
	const report = compareSuite(extended, abba(a, b), { frequent: ['slow'] });
	assert.equal(report.cases.slow.frequent, true);
	assert.ok(report.geomean < 1);
	assert.deepEqual(report.flags, ['extended:slow']);
	assert.equal(report.passed, false);
	const unconfirmed = compareSuite(extended, [a, b, a, a]);
	assert.equal(unconfirmed.cases.slow.unconfirmed, true);
	assert.deepEqual(unconfirmed.flags, []);
	const jitter = capture(n => ({ slow: n % 4 === 0 ? 3 : 5, fast: 1, 'round-ms': 4 }));
	assert.deepEqual(compareSuite(extended, abba(a, jitter)).flags, []);
	assert.deepEqual(compareSuite(extended, abba(a, readings(4.1))).flags, []);
	const cold = capture(n => ({ slow: n === 1 ? 10 : 3, fast: 1, 'round-ms': 4 }));
	const first = compareSuite(extended, abba(a, cold));
	assert.deepEqual(first.flags, []);
	assert.deepEqual(first.firstUseFlags, ['extended:slow']);
	assert.equal(attributeCase('extended:slow', [{ stage: 'NG3', report: unconfirmed }, { stage: 'NG4', report }]), 'NG4');
	assert.throws(() => attributeCase('slow', [{ stage: 'NG3', report: compareSuite(extended, [a, b]) }]), /ABBA/);
	assert.throws(() => compareSuite(extended, [a, b, a]), /ABBA/);
	assert.throws(() => compareSuite(extended, [a, capture({ fast: 1 })]), /Mismatched/);
});

test('resolve aliases, keep native floors distinct and apply the tightest cycle gate', () => {
	const config = { board: { port: 'COM8' }, suites: [extended], frequent: ['long'],
		aliases: { long: 'extended:slow' },
		floors: { c: { long: 3 }, cppInt: { slow: 6 }, cppDouble: { 'extended:slow': 12 }, cppTyped: { slow: 24 } },
		gates: [{ stage: 'NG3', case: 'extended:slow', cycles: 700 }, { stage: 'NG5', case: 'long', cycles: 460 }] };
	const runs = { extended: abba(readings(3), readings(2)) };
	const report = analyzeSession(config, runs);
	assert.equal(report.gates.length, 2);
	assert.ok(report.gates.every(g => !g.met && g.limit === 460));
	const [suite] = report.suites;
	assert.equal(suite.cases.slow.frequent, true);
	assert.deepEqual(Object.values(suite.cases.slow.floors).map(f => f.candidate), [160, 80, 40, 20]);
	assert.ok(Math.abs(suite.geomean - Math.sqrt(2 / 3)) < 1e-12);
	assert.equal(suite.roundTime.control.inclusive, 4);
	assert.match(renderReport(report), /compared with COM46/);
	config.gates[1].cycles = 480;
	assert.ok(analyzeSession(config, runs).passed);
	config.gates[1].case = 'absent';
	assert.throws(() => analyzeSession(config, runs), /Missing gate/);
});

test('sensitivity excludes exactly one best case or the entire Map/Set group without changing gates', () => {
	const suite = { ...extended, geomeanExclude: ['excluded'] };
	const control = capture({ 'map-get': 4, 'set-add-8': 4, 'array-map-inclusive': 2, other: 1, excluded: 100, 'round-ms': 50 });
	const candidate = capture({ 'map-get': 1, 'set-add-8': 1, 'array-map-inclusive': 2, other: 1, excluded: 1, 'round-ms': 5 });
	const report = analyzeSession({ suites: [suite] }, { extended: abba(control, candidate) });
	const [result] = report.suites;
	assert.equal(report.passed, true);
	assert.equal(result.geomean, 0.5);
	const { withoutLargestImprovement: single, withoutMapSet } = result.sensitivity;
	assert.equal(single.case, 'map-get');
	assert.equal(single.count, 3);
	assert.ok(Math.abs(single.geomean - Math.cbrt(0.25)) < 1e-12);
	assert.deepEqual(withoutMapSet, { count: 2, geomean: 1 });
	const md = renderReport(report);
	assert.match(md, /largest relative improvement, map-get/);
	assert.match(md, /Without all Map and Set cases — 1 \(2 cases remaining\)/);
	assert.match(md, /Round time 50 → 5 ms \(-45 ms, -90%\)/);
	assert.match(md, /map-get .* \| -3 \| -75% \|/);
	const only = compareSuite(extended, abba(capture({ 'set-add': 1 }), capture({ 'set-add': 0.5 })));
	assert.deepEqual(only.sensitivity.withoutMapSet, { count: 0, geomean: null });
	assert.equal(only.sensitivity.withoutLargestImprovement.geomean, null);
	assert.deepEqual(compareSuite(extended, abba(control, control)).sensitivity.withoutLargestImprovement, null);
});

test('report small nonoverlapping slowdowns in both orders even when the suite passes', () => {
	const a = readings(0.125, 4), b = readings(0.1875, 1);
	const report = analyzeSession({ suites: [extended] }, { extended: abba(a, b) });
	const [result] = report.suites;
	assert.equal(report.passed, true);
	assert.deepEqual(result.flags, []);
	assert.equal(result.cases.slow.belowThreshold, true);
	assert.equal(result.cases.slow.percent, 50);
	assert.equal(result.cases.fast.belowThreshold, false);
	assert.match(renderReport(report), /slow .* \| \+0\.0625 \| \+50% \|.*\*\*small repeated slowdown\*\*/);
	assert.equal(compareSuite(extended, [a, b]).cases.slow.belowThreshold, false);
	assert.equal(compareSuite(extended, [a, b, a, a]).cases.slow.belowThreshold, false);
	const custom = compareSuite(extended, abba(a, b), { noise: { absoluteUs: 0.01 } });
	assert.equal(custom.cases.slow.flagged, true);
	assert.equal(custom.cases.slow.belowThreshold, false);
});

test('count only selected limits and retain shared-case gates in each stage', () => {
	const gates = [{ stage: 'NG6', case: 'slow', cycles: 240 }, { stage: 'NG10', case: 'slow', cycles: 300 },
		{ stage: 'NG6', case: 'fast', cycles: 240 }];
	const report = analyzeSession({ suites: [extended], gates }, { extended: abba(readings(3), readings(2)) });
	assert.deepEqual(report.selectedLimits, { met: 1, total: 3, byStage: [
		{ stage: 'NG6', met: 1, total: 2 }, { stage: 'NG10', met: 0, total: 1 },
	] });
	assert.match(renderReport(report), /Selected limits only[\s\S]*Met 1 of 3[\s\S]*\| NG6 \| 1 \| 2 \|/);
	assert.equal(report.passed, false);
});

test('original cycle limits cover the named cases in all three suites and exclude NG1 estimates', () => {
	const sample = keys => Object.fromEntries(keys.split(' ').map(key => [key, 0.001]));
	const primary = capture({
		...sample('empty-loop closure-call direct-call method-call class-field-read object-field-read class-field-write ' +
			'buffer-index-read buffer-readInt16LE string-switch-6 map-get class-allocation json-typed array-push-pop ' +
			'clock-read string-equals string-concat array-index-read array-index-write array-for-of array-map-inclusive'),
		'byte-scan': 3.556, 'stepped-int16-sum': 0.140, 'pcm-level': 57.7385, 'round-ms': 50,
	});
	const extra = capture(sample('class-local-read class-escaping-store map-set-256 set-add-256 map-set-8 set-add-8 ' +
		'map-get-256 map-has-256 set-has-256 map-for-of-256 set-for-of-256 map-keys-next-256 generator-for-of ' +
		'async-for-await json-parse-32B json-parse-128B json-parse-1024B json-typed-32B json-typed-128B json-typed-1024B'));
	const asyncRun = capture(sample('async-steady-us async-first-us async-short-us'));
	const report = analyzeSession({ suites: [main, extended, asyncSuite] },
		{ main: abba(primary, primary), extended: abba(extra, extra), async: abba(asyncRun, asyncRun) });
	assert.match(renderReport(report), /selected timing checks passed/);
	assert.equal(report.passed, true);
	assert.equal(report.selectedLimits.total, 0);
	const { byStage, historical } = report.roadmap;
	assert.deepEqual(byStage.map(({ stage, met, measured, total }) => [stage, met, measured, total]),
		// The five stringify limits need the stand-alone JSON control.
		[14, 6, 6, 4, 2, 2, 15, 5, 5, 1].map((count, i) => ['NG' + (i + 1), count, count, i === 8 ? 10 : count]));
	assert.deepEqual(historical.map(row => [row.case, row.estimateUs, row.actualUs, row.met]), [
		['byte-scan', 0.018, 3.556, false], ['stepped-int16-sum', 0.068, 0.140, true], ['pcm-level', 19.8, 57.7385, true],
	]);
	const md = renderReport(report);
	assert.match(md, /NG1 historical 3× comparisons/);
	assert.match(md, /\| byte-scan \| 3.556 \| 0.018 \| 197.5556 \| no \|/);
});

test('stage coverage distinguishes shared limits and absent measurements without affecting the verdict', () => {
	const data = capture({ 'class-escaping-store': [1, 300], 'class-local-read': [1, 16],
		'async-steady-us': [1, 1], 'map-get-256': [1, 50.25], 'map-has-256': [1, 40.76], 'set-has-256': [1, 43.25] });
	const report = analyzeSession({ suites: [extended], gates: [{ stage: 'NG2', case: 'class-escaping-store', cycles: 1850 }] },
		{ extended: abba(data, data) });
	assert.equal(report.passed, true);
	assert.deepEqual(report.flags, []);
	assert.equal(report.selectedLimits.met, 1);
	const stages = report.roadmap.byStage;
	assert.deepEqual(stages.map(s => [s.met, s.measured]), [
		[1, 1], [1, 1], [0, 0], [0, 0], [0, 0], [1, 2], [2, 3], [0, 0], [0, 0], [0, 1],
	]);
	assert.deepEqual(report.roadmap.historical, []);
	const md = renderReport(report);
	assert.match(md, /\| NG6 \| 1 \| 2 \| 2 \| extended:class-local-read \(16 \/ 10\) \| — \|/);
	assert.match(md, /\| NG10 \| 0 \| 1 \| 1 \| extended:class-escaping-store \(300 \/ 150\)/);
	assert.match(md, /\| NG4 \| 0 \| 0 \| 4 \| — \| async:async-first-us/);
	assert.doesNotMatch(md, /historical 3× comparisons/);
});

test('drift and A/A use the session tolerance and expose individual outliers', () => {
	const ref = readings(100, 100);
	assert.ok(checkDrift(extended, ref, readings(101, 101)).passed);
	assert.equal(checkDrift(extended, ref, readings(101, 101), { aa: true }).passed, false);
	const drift = checkDrift(extended, ref, readings(98, 98));
	assert.deepEqual(drift.flags, ['extended:slow', 'extended:fast']);
	assert.equal(drift.passed, false);
});

test('async evidence requires matching ABBA, timing, code metadata, measured RAM and workloads', () => {
	const timing = (first, steady, short = 100) => capture({
		'async-first-us': first, 'async-short-us': short, 'async-steady-us': steady });
	const meta = { board: 'ES3C28P', cpuMhz: 240, cacheKiB: 32, iramBytes: 4096, fingerprint: 'a'.repeat(64),
		applications: { ['b'.repeat(64)]: { minFreeInternal: 65536 } }, workloads: { page: { control: 100, candidate: 101 } } };
	const a = timing(100, 100), b = timing(90, 97), report = compareSuite(asyncSuite, abba(a, b));
	assert.ok(asyncPlacementEvidence(meta, report).improved);
	for (const trial of [timing(90.1, 97), timing(90, 97.01), timing(80, 90, 102)])
		assert.equal(asyncPlacementEvidence(meta, compareSuite(asyncSuite, abba(a, trial))).improved, false);
	for (const bad of [{ applications: {} }, { fingerprint: '' }, { iramBytes: 4097 }, { workloads: {} },
		{ board: 'COM8' }, { workloads: { page: { control: 100, candidate: NaN } } }])
		assert.throws(() => asyncPlacementEvidence({ ...meta, ...bad }, report));
	assert.throws(() => asyncPlacementEvidence(meta, compareSuite(asyncSuite, [a, b])), /ABBA/);
});
