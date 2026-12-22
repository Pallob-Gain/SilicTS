// SilicTS board timing analysis. Project license not selected.
// Offline only. Never derive a benchmark verdict from an upload log or a partial run.
import { roadmapCoverage } from './board-kit-roadmap.mjs';

const fault = /Guru Meditation|Backtrace:|task_wdt|abort\(\)|panicked at|assert failed|ASSERT \d+|Brownout|memory allocation of/i;
const reset = /rst:0x|cpu_start: Pro cpu start|start in 4/i;
const sample = /^(BENCH|CYC) ([1-9]\d*) ([\w.+-]+) (-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|n\/a)$/;
const mainInclusive = { base: 'empty-loop', exclude: ['empty-loop', 'empty-loop+forced', 'array-map-inclusive',
	'byte-scan', 'stepped-int16-sum', 'pcm-level', 'round-ms'] };
const floorNames = ['c', 'cppInt', 'cppDouble', 'cppTyped', 'cppTypedClang'];
const positive = x => Number.isFinite(x) && x > 0;
const median = sorted => sorted.length % 2 ? sorted[sorted.length >> 1] : (sorted[(sorted.length >> 1) - 1] + sorted[sorted.length >> 1]) / 2;
// Compensated summation reproduces the legacy NG1 Python report even at
// the last digit of the geometric mean.
function mean(values) {
	let sum = 0, correction = 0;
	for (const x of values) {
		const total = sum + x;
		correction += Math.abs(sum) >= Math.abs(x) ? (sum - total) + x : (x - total) + sum;
		sum = total;
	}
	return (sum + correction) / values.length;
}
const geometric = values => values.length && values.every(positive) ? Math.exp(mean(values.map(Math.log))) : null;
const roundTime = suite => suite.roundTime ?? 'round-ms';

export function parseCapture(raw, suite) {
	const { name, rounds: [first, last] = [2, 26], cpuMhz = 240 } = suite;
	if (first !== 2 || !Number.isSafeInteger(last) || last < 26 || !positive(cpuMhz))
		throw new Error('Expected at least 25 timed rounds starting at round 2 and a positive CPU frequency');
	const rows = new Map(), cycles = new Map(), names = new Set(), unavailable = new Set();
	const text = Buffer.from(raw).toString('utf8');
	const failure = text.match(fault);
	if (failure) throw new Error('Board fault: ' + failure[0]);
	let final = !suite.final;
	for (const line of text.split(/\r?\n/)) {
		if ((rows.size || cycles.size) && reset.test(line)) throw new Error('Board reset during capture');
		const index = line.search(/\b(?:BENCH|CYC)\s/);
		if (index < 0) continue;
		const match = sample.exec(line.slice(index).trim());
		if (!match) throw new Error('Malformed benchmark line');
		const [, type, number, key, value] = match;
		const round = Number(number), table = type === 'BENCH' ? rows : cycles;
		if (!Number.isSafeInteger(round) || (value !== 'n/a' && !Number.isFinite(Number(value))))
			throw new Error('Invalid sample for ' + key);
		if (match[0] === suite.final || match[0].startsWith(suite.final + ' ')) final = true;
		if (!table.has(round)) table.set(round, new Map());
		const row = table.get(round);
		if (row.has(key)) throw new Error('Duplicate sample in round ' + round + ' for ' + key);
		if (value === 'n/a') {
			if (table !== rows || !(suite.unmeasured ?? ['async-native-rt-us']).includes(key))
				throw new Error('Missing measurement for ' + key);
			unavailable.add(key);
		}
		row.set(key, Number(value));
		names.add(key);
	}
	if (!rows.size) throw new Error('No BENCH samples');
	if (!final) throw new Error('Missing final marker ' + suite.final);
	if (rows.size < last) throw new Error('Missing benchmark rounds');
	for (const key of suite.cases ?? []) if (!names.has(key)) throw new Error('Missing case ' + key);
	const inclusive = suite.inclusive ?? (name === 'main' || name === 'adaptive' ? mainInclusive : null);
	const cases = Object.create(null);
	for (const key of names) {
		const timed = key !== roundTime(suite);
		const base = timed && inclusive && key !== inclusive.base && !(inclusive.exclude ?? []).includes(key)
			? inclusive.base + (key.endsWith('+forced') ? '+forced' : '') : null;
		const measuredCycles = timed && cycles.size > 0;
		const values = [], totals = [], clocks = [];
		let round1;
		for (let round = 1; round <= last; ++round) {
			const read = (table, k) => {
				const x = table.get(round)?.get(k);
				if (!Number.isFinite(x)) throw new Error('Missing ' + k + ' in round ' + round);
				return x;
			};
			if (unavailable.has(key)) {
				if (!Number.isNaN(rows.get(round)?.get(key))) throw new Error('Inconsistent n/a for ' + key);
				continue;
			}
			const x = read(rows, key);
			// Restore the loop cost in the same round, before computing all percentiles.
			const total = x + (base ? read(rows, base) : 0);
			const cyc = measuredCycles ? read(cycles, key) + (base ? read(cycles, base) : 0) : total * cpuMhz;
			if (!Number.isFinite(total) || !Number.isFinite(cyc)) throw new Error('Invalid total for ' + key);
			if (round === 1) round1 = total;
			else { values.push(x); totals.push(total); clocks.push(cyc); }
		}
		if (unavailable.has(key)) continue;
		const ascending = (a, b) => a - b;
		totals.sort(ascending);
		const tail = Math.floor(totals.length / 10);
		cases[key] = { median: median(values.sort(ascending)), inclusive: median(totals),
			p10: totals[tail], p90: totals.at(-1 - tail), round1, cycles: timed ? median(clocks.sort(ascending)) : null };
	}
	if (!Object.keys(cases).length) throw new Error('No measured cases');
	return { name, rounds: [first, last], cpuMhz, cases, unmeasured: [...unavailable] };
}

const matches = (alias, suite, key, aliases) => {
	const target = aliases?.[alias] ?? alias;
	return target === key || target === suite + ':' + key;
};
const metrics = ['median', 'inclusive', 'p10', 'p90', 'round1', 'cycles'];
function combine(samples) {
	return Object.fromEntries(metrics.map(k => [k, samples[0][k] === null ? null : mean(samples.map(s => s[k]))]));
}

// Report sensitivity on exactly the cases included in the suite mean.
// Remove only one case on a tie, in capture order. Neither mean is a gate.
function sensitivity(keys, cases) {
	let best = null;
	for (const key of keys) {
		const ratio = cases[key].ratio;
		if (positive(ratio) && ratio < (best === null ? 1 : cases[best].ratio)) best = key;
	}
	const excluding = omit => {
		const kept = keys.filter(key => !omit(key));
		if (kept.length === keys.length) return null;
		return { count: kept.length, geomean: geometric(kept.map(key => cases[key].ratio)) };
	};
	return {
		withoutLargestImprovement: best === null ? null : { case: best, ...excluding(key => key === best) },
		withoutMapSet: excluding(key => /^(?:map|set)-/.test(key)),
	};
}

function compareRuns(suite, runs, options) {
	const { name } = suite, { aliases, gates = [], frequent = [], floors = {}, reportOnly = {}, hoisted = [] } = options;
	const threshold = options.noise?.absoluteUs ?? 0.1;
	if (!Number.isFinite(threshold) || threshold < 0) throw new Error('Invalid absolute timing threshold');
	if (![2, 4].includes(runs.length)) throw new Error('Expected an AB pair or ABBA');
	const paired = runs.length === 4;
	const keys = Object.keys(runs[0].cases);
	if (!keys.length || runs.some(run => run.name !== name || run.cpuMhz !== runs[0].cpuMhz ||
		String(run.rounds) !== String(runs[0].rounds) || keys.length !== Object.keys(run.cases).length ||
		keys.some(k => !Object.hasOwn(run.cases, k)))) throw new Error('Mismatched runs for ' + name);
	const cases = Object.create(null), flags = [], firstUseFlags = [], verdicts = [], included = [];
	for (const key of keys) {
		const id = name + ':' + key, match = alias => matches(alias, name, key, aliases);
		const [a, b, b2, a2] = runs.map(r => r.cases[key]);
		const control = combine(paired ? [a, a2] : [a]), candidate = combine(paired ? [b, b2] : [b]);
		const isRound = key === roundTime(suite);
		const ratio = positive(control.inclusive) && positive(candidate.inclusive) ? candidate.inclusive / control.inclusive : null;
		if (!isRound && !suite.geomeanExclude?.includes(key)) included.push(key);
		const slower = (x, y) => y.p10 > x.p90 && y.inclusive > x.inclusive + threshold;
		const signal = !isRound && slower(a, b), repeat = !isRound && paired && slower(a2, b2);
		const flagged = signal && repeat;
		if (flagged) flags.push(id);
		// A small absolute change can be a large percentage of a fast operation.
		// Show it if both orders have disjoint central ranges, even when one
		// or both median changes fall within the configured noise allowance.
		const belowThreshold = !isRound && paired && !flagged && b.p10 > a.p90 && b2.p10 > a2.p90;
		const firstUse = !isRound && paired && Math.min(b.round1, b2.round1) > Math.max(a.round1, a2.round1) + threshold;
		if (firstUse) firstUseFlags.push(id);
		const against = Object.create(null);
		for (const column of floorNames) {
			const data = floors[column];
			const value = data?.[id] ?? data?.[key] ?? data?.[Object.keys(data ?? {}).find(match)];
			if (!isRound && positive(value)) against[column] = { control: control.cycles / value, candidate: candidate.cycles / value };
		}
		cases[key] = { control, candidate, ratio, delta: candidate.inclusive - control.inclusive,
			percent: ratio === null ? null : (ratio - 1) * 100, belowThreshold, floors: against,
			frequent: frequent.some(match), flagged, firstUse, unconfirmed: signal !== repeat,
			reportOnly: Object.hasOwn(reportOnly, id) };
		const limits = gates.filter(g => match(g.case));
		for (const gate of limits) {
			const limit = Math.min(...limits.map(g => g.cycles));
			if (!positive(limit) || isRound) throw new Error('Invalid cycle gate for ' + id);
			verdicts.push({ ...gate, case: id, limit, actual: candidate.cycles, met: candidate.cycles <= limit });
		}
	}
	const byFloor = Object.create(null);
	for (const column of floorNames) {
		// A lower bound cannot support a mean.
		const items = Object.entries(cases).filter(([, row]) => !row.reportOnly && row.floors[column]);
		const means = rows => ({ count: rows.length, control: geometric(rows.map(([, row]) => row.floors[column].control)),
			candidate: geometric(rows.map(([, row]) => row.floors[column].candidate)) });
		// Hoisted cases compare two nearly empty loops.
		const working = items.filter(([key]) => !hoisted.includes(name + ':' + key));
		if (items.length) byFloor[column] = { ...means(items), working: working.length < items.length ? means(working) : null };
	}
	const geomean = geometric(included.map(key => cases[key].ratio));
	return { name, cpuMhz: runs[0].cpuMhz, paired, geomean, sensitivity: sensitivity(included, cases),
		noiseUs: threshold, cases, flags, firstUseFlags, gates: verdicts, floors: byFloor,
		roundTime: cases[roundTime(suite)] ?? null, unmeasured: [...new Set(runs.flatMap(r => r.unmeasured ?? []))],
		passed: paired && positive(geomean) && (suite.targetImprovement ? geomean < 1 : geomean <= 1)
			&& !flags.length && !firstUseFlags.length && verdicts.every(g => g.met) };
}

export function compareSuite(suite, runs, options = {}) {
	return compareRuns(suite, runs.map(run => run.cases ? run : parseCapture(run, suite)), options);
}

// A/A checks use the same statistics with a tighter tolerance than cross-day drift.
export function checkDrift(suite, stored, today, { aa = false, noise } = {}) {
	const report = compareSuite(suite, [stored, today], { noise });
	const tolerance = aa ? 0.005 : 0.01;
	const flags = Object.entries(report.cases).filter(([key, c]) => key !== roundTime(suite) && (c.unconfirmed ||
		(c.control.p10 > c.candidate.p90 && c.control.inclusive > c.candidate.inclusive + (noise?.absoluteUs ?? 0.1))))
		.map(([key]) => suite.name + ':' + key);
	return { geomean: report.geomean, tolerance, flags,
		passed: report.geomean >= 1 - tolerance && report.geomean <= 1 + tolerance };
}

// Each stage comparison is against its immediate predecessor, in merge order.
export function attributeCase(caseName, stages) {
	for (const { stage, report } of stages) {
		if (!stage || !report.paired || !Object.keys(report.cases).some(k => matches(caseName, report.name, k)))
			throw new Error('Missing stage ABBA for ' + caseName);
		if (report.flags.some(id => id === caseName || id === report.name + ':' + caseName)) return stage;
	}
	return null;
}

function selectedLimits(gates) {
	const byStage = new Map();
	for (const { stage, met } of gates) {
		if (!byStage.has(stage)) byStage.set(stage, { stage, met: 0, total: 0 });
		const count = byStage.get(stage);
		count.total++;
		if (met) count.met++;
	}
	return { met: gates.filter(g => g.met).length, total: gates.length, byStage: [...byStage.values()] };
}

export function analyzeSession(config, runsBySuite) {
	const suites = config.suites.map(suite => compareSuite(suite, runsBySuite[suite.name] ?? [], config));
	if (!suites.length || new Set(suites.map(s => s.name)).size !== suites.length) throw new Error('Expected unique suites');
	const gates = suites.flatMap(s => s.gates);
	for (const gate of config.gates ?? []) {
		if (!suites.some(s => Object.keys(s.cases).some(k => matches(gate.case, s.name, k, config.aliases))))
			throw new Error('Missing gate case ' + gate.case);
	}
	const board = config.board?.port ?? 'unspecified';
	return { board, suites, gates, selectedLimits: selectedLimits(gates), roadmap: roadmapCoverage(suites),
		flags: suites.flatMap(s => s.flags), firstUseFlags: suites.flatMap(s => s.firstUseFlags),
		passed: suites.every(s => s.passed) };
}

// The builder must *also* match this record to the actual object and application
// and check its reserves before selection. Evidence alone never opts an image in.
export function asyncPlacementEvidence(meta, comparison) {
	const { board, cpuMhz, cacheKiB, fingerprint, iramBytes, applications, workloads } = meta;
	const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
	if (board !== 'ES3C28P' || cpuMhz !== 240 || ![16, 32].includes(cacheKiB) || !sha(fingerprint) ||
		!Number.isInteger(iramBytes) || iramBytes < 1 || iramBytes > 4096 || comparison.cpuMhz !== cpuMhz || !comparison.paired || comparison.name !== 'async')
		throw new Error('Invalid async placement evidence metadata or missing ABBA');
	if (!Object.keys(applications ?? {}).length || Object.entries(applications).some(([hash, app]) =>
		!sha(hash) || !Number.isSafeInteger(app?.minFreeInternal) || app.minFreeInternal < 0))
		throw new Error('Expected measured internal RAM by package hash');
	if (!Object.keys(workloads ?? {}).length) throw new Error('Expected paired workload medians');
	const cases = Object.fromEntries(Object.entries(comparison.cases).filter(([key]) => key !== 'round-ms')
		.map(([key, row]) => [key, { flash: row.control.inclusive, iram: row.candidate.inclusive }]));
	const first = cases['async-first-us'], steady = cases['async-steady-us'];
	if (!first || !steady || !cases['async-short-us']) throw new Error('Incomplete async evidence');
	const pairs = [...Object.values(cases), ...Object.values(workloads).map(w => ({ flash: w.control, iram: w.candidate }))];
	if (pairs.some(p => !positive(p.flash) || !positive(p.iram))) throw new Error('Invalid paired timing');
	const improved = first.iram <= first.flash * 0.9 && steady.iram <= steady.flash * 0.97 &&
		pairs.every(p => p.iram <= p.flash * 1.01);
	return { board, cpuMhz, cacheKiB, fingerprint, iramBytes, cases, workloads, applications, improved };
}

const fmt = n => Number.isFinite(n) ? Number(n.toFixed(4)) : '—';
const pair = (a, b) => fmt(a) + ' → ' + fmt(b);
const spread = item => fmt(item.inclusive) + ' (' + fmt(item.p10) + '–' + fmt(item.p90) + ')';
const signed = n => Number.isFinite(n) ? (n > 0 ? '+' : '') + fmt(n) : '—';
const percent = n => Number.isFinite(n) ? signed(n) + '%' : '—';
function renderRoadmap(lines, { byStage, historical, referenced = [], simulated = [] }) {
	if (!byStage.some(stage => stage.measured) && !historical.length && !referenced.length && !simulated.length) return;
	lines.push('', '## Original NG timing limits', '',
		'Candidate cycles are compared independently with each stage’s original limit. ' +
		'These diagnostics cover timing only and do not change the session verdict.',
		'', '| Stage | Met | Measured | Total | Missed (actual / limit in cycles) | Missing measurement |',
		'|---|---:|---:|---:|---|---|');
	for (const { stage, met, measured, total, rows } of byStage) {
		const missed = rows.filter(row => row.met === false)
			.map(row => row.case + ' (' + fmt(row.actual) + ' / ' + row.limit + ')');
		const missing = rows.filter(row => row.met === null).map(row => row.case);
		lines.push('| ' + [stage, met, measured, total, missed.join(', ') || '—', missing.join(', ') || '—'].join(' | ') + ' |');
	}
	if (referenced.length) {
		lines.push('', '### Comparisons with measured C', '', 'These use the C reference of this report and stay outside all limit counts.',
			'', '| Case | Candidate / C | Goal | Met |', '|---|---:|---:|---|');
		for (const row of referenced)
			lines.push('| ' + [row.case, fmt(row.ratio), row.goal, row.met ? 'yes' : 'no'].join(' | ') + ' |');
	}
	if (historical.length) {
		lines.push('', '### NG1 historical 3× comparisons', '',
			'The C estimates come from an earlier ES3C28P run. These comparisons are excluded from all limit counts.',
			'', '| Case | Candidate (µs) | Historical C estimate (µs) | Candidate / C | Within 3× |',
			'|---|---:|---:|---:|---|');
		for (const row of historical)
			lines.push('| ' + [row.case, row.actualUs, row.estimateUs, fmt(row.ratio), row.met ? 'yes' : 'no'].join(' | ') + ' |');
	}
	if (simulated.length) {
		lines.push('', '### Simulated C references', '',
			'The C cycles come from a simulation. The goal of 1.5 times C stays open until the reference runs on the board. ' +
			'These rows are excluded from all limit counts.',
			'', '| Case | Candidate (cycles) | Simulated C (cycles) | Candidate / C |', '|---|---:|---:|---:|');
		for (const row of simulated)
			lines.push('| ' + [row.case, fmt(row.actual), row.reference, fmt(row.ratio)].join(' | ') + ' |');
	}
}

const floorTitles = { c: 'C', cppInt: 'C++ int', cppDouble: 'C++ double', cppTyped: 'Same types', cppTypedClang: 'Same types Clang' };
function renderForced(lines, name, rows, { commits, unhoisted, hoistedAt }, suites) {
	const columns = floorNames.filter(column => Object.values(rows).some(row => Object.hasOwn(row, column)));
	const measured = suites.find(suite => suite.name === name)?.cases ?? {};
	const short = commit => String(commit).slice(0, 9);
	lines.push('', 'The plain references assume that SilicTS moves the work of these ' + name + ' cases out of its loop, as it did at commit ' +
		hoistedAt + '.' + (commits ? ' These images are ' + short(commits.control) + ' and ' + short(commits.candidate) + '.' : '') +
		' The references below repeated the work on every iteration. All values are cycles, loop included.',
		'', '| Case | SilicTS control | SilicTS candidate | ' + columns.map(column => floorTitles[column] + ' repeated').join(' | ') + ' |',
		'|---|---:|---:|' + columns.map(() => '---:|').join(''));
	for (const [key, row] of Object.entries(rows)) {
		const plain = key.replace('+forced', ''), item = measured[plain];
		lines.push('| ' + [plain, fmt(item?.control.cycles), fmt(item?.candidate.cycles), ...columns.map(column => fmt(row[column]))].join(' | ') + ' |');
	}
	const again = unhoisted.filter(id => id.startsWith(name + ':')).map(id => id.slice(name.length + 1));
	if (!Object.hasOwn(rows, 'empty-loop+forced')) lines.push('', 'This suite has no empty loop, so these times cannot confirm the assumption. Disassemble the images.');
	else if (again.length) lines.push('', '**SilicTS repeats the work of ' + again.join(', ') + ' in at least one image.** ' +
		'It costs more than half of the repeated reference above the empty loop. The plain references do not fit, so these cases have no ratio. Compare them in the table.');
	else lines.push('', 'No case costs more than half of the repeated work above the empty loop. A single load can still hide in these times.');
}

function renderReferences(lines, { suites, references, configuredFloors: { used = [], replaced = [] } = {} }) {
	if (!references && !used.length) return;
	lines.push('', '## C and C++ references');
	const titles = columns => columns.map(column => floorTitles[column] ?? column).join(', ');
	if (used.length) lines.push('', '**Configured columns ' + titles(used) + ' hold values from earlier runs.** No image of this session measured them.');
	if (!references) return;
	const { ids, sameSession, forced, reportOnly } = references;
	if (replaced.length) lines.push('', 'The images below fill ' + titles(replaced) + '. The configured values of these columns were ignored.');
	lines.push('', (sameSession ? 'These images ran in this session on the same board. ' :
		'**These captures come from outside this session.** ') + 'Every result and case list matched. ' +
		'Images ' + ids.join(', ') + '.');
	for (const reason of new Set(Object.values(reportOnly))) {
		const ids = Object.keys(reportOnly).filter(id => reportOnly[id] === reason);
		lines.push('', 'The references of ' + ids.join(', ') + ' are **report only** and enter no mean. ' + reason);
	}
	for (const [name, rows] of Object.entries(forced)) renderForced(lines, name, rows, references, suites);
}

export function renderReport(report) {
	const lines = ['# Timing on ' + report.board, '', report.passed ? 'The selected timing checks passed. See the roadmap below for coverage.' : 'Timing gates need review.'];
	if (report.board === 'COM8') lines.push('', 'Reference board results cannot be compared with COM46.');
	if (report.accounting) {
		lines.push('', '## Instruction counts per command', '');
		for (const [suite, counts] of Object.entries(report.accounting))
			lines.push('- ' + suite + ' — ' + counts.join(' + '));
	}
	if (report.ng4) {
		const { elapsedUs, batches } = report.ng4;
		lines.push('', '## NG4 async soak', '', 'The suspended stream reset cleanly. The replacement completed ' +
			batches + ' batches of 16,384 ready awaits and a timer over ' + elapsedUs / 1e6 + ' seconds.');
	}
	if (report.ng3) {
		lines.push('', '## NG3 control trials', '', 'Times run from the first writer timestamp to the owner observation in test mode.',
			'', '| Control word | Startup instructions | Mode | PSRAM traffic | Samples | p50 µs | p99 µs | Max µs |',
			'|---|---:|---|---|---:|---:|---:|---:|');
		for (const [placement, result] of Object.entries(report.ng3)) {
			for (const row of result.latency)
				lines.push('| ' + [placement, result.instructions, row.mode, row.traffic ? 'yes' : 'no',
					row.samples, row.p50, row.p99, row.max].join(' | ') + ' |');
		}
		if (report.ng3.psram?.workerFailure) lines.push('', 'The worker failure interrupted the owner loop.');
	}
	renderReferences(lines, report);
	if (Object.keys(report.controls ?? {}).length) {
		const measured = report.references?.controls ?? {};
		const columns = floorNames.filter(column => Object.values(measured).some(item => Object.hasOwn(item, column)));
		lines.push('', '## Stand-alone controls', '', 'All 27 rounds passed their checksums. Medians use rounds 2–26. ' +
			'These programs have no NG1 counterpart and do not contribute to the paired comparison.',
			'', '| Program | Case | µs/op |' + columns.map(column => ' ' + floorTitles[column] + ' |').join(''),
			'|---|---|---:|' + columns.map(() => '---:|').join(''));
		for (const [name, probe] of Object.entries(report.controls)) {
			for (const [key, row] of Object.entries(probe.cases))
				lines.push('| ' + [name, key, fmt(row.median), ...columns.map(column =>
					fmt(row.cycles / measured[name]?.[column]?.[key]))].join(' | ') + ' |');
		}
		if (columns.length) lines.push('', 'Reference columns are SilicTS cycles divided by reference cycles.');
	}
	if (Object.keys(report.workloadMemory ?? {}).length) {
		lines.push('', '## Workload memory', '', 'Free bytes, control → candidate. PSRAM minima use periodic samples. These profiles do not measure touch latency.',
			'', '| Workload | Internal minimum | Main stack minimum | Sampled PSRAM minimum | Final internal | Sampled largest block | Touch stack minimum |',
			'|---|---:|---:|---:|---:|---:|---:|');
		for (const [name, { control, candidate }] of Object.entries(report.workloadMemory)) {
			const cells = ['minInternalFree', 'minStackFree', 'minSampledPsramFree', 'finalInternalFree', 'minSampledLargestBlock', 'minTouchStackFree']
				.map(key => pair(control[key], candidate[key]));
			lines.push('| ' + [name, ...cells].join(' | ') + ' |');
		}
	}
	if (Object.keys(report.workloads ?? {}).length) {
		lines.push('', '## Workload images', '', 'Control → candidate.', '', '| Workload | Application bytes |', '|---|---:|');
		// Images frozen by an older kit carry no size.
		const size = bytes => bytes === undefined ? 'not recorded' : fmt(bytes);
		for (const [name, { applicationBytes }] of Object.entries(report.workloads))
			lines.push('| ' + name + ' | ' + size(applicationBytes.control) + ' → ' + size(applicationBytes.candidate) + ' |');
	}
	if (Object.keys(report.diagnostics ?? {}).length) {
		lines.push('', '## Diagnostic builds', '', 'These captures are excluded from the speed comparisons.');
		for (const [name, p] of Object.entries(report.diagnostics)) {
			lines.push('', '### ' + name, '', 'Minimum free internal RAM ' + p.memory.minimum +
				' bytes. Minimum free main stack ' + p.memory.stackFree + ' bytes.');
			if (name === 'async-handoff') lines.push('', p.pickShare === null ? 'No eligible adjacent handoffs.' :
				'Selection took ' + fmt(p.pickShare * 100) + '% of active handoff cycles across ' +
				p.phases['handoff-active'].count + ' adjacent resumes. Timer sleep is excluded.');
			if (name === 'async-controls') lines.push('', 'Repeated ready awaits took the fast path ' +
				p.outcomes['repeat-fast'] + ' times and the general path ' + p.outcomes['repeat-general'] + ' times.');
			if (p.nativeRoundTripUs) {
				const { first, median, p10, p90 } = p.nativeRoundTripUs;
				lines.push('', 'One offline interface query took ' + fmt(first) +
					' µs on first use, including worker startup. The median for rounds 2–26 was ' +
					fmt(median) + ' µs (p10–p90 ' + fmt(p10) + '–' + fmt(p90) + ' µs).');
			}
			if (p.initial) for (const [kind, site] of Object.entries(p.initial.sites)) {
				if (!site) continue;
				if (kind === 'private') {
					lines.push('', 'Private child in function ' + site.function + ' at PC ' + site.pc +
						'. Slot and byte columns show per-park means. Arena capacity includes the caller. ' +
						'Saved bytes exclude the task header. Park timings can overlap child-park above.',
						'', '| Storage | Parks | Occupied slots | Frame slots | Arena slots | Saved bytes | First cycles | Mean later cycles |',
						'|---|---:|---:|---:|---:|---:|---:|---:|');
					for (const [storage, t] of Object.entries(p.initial.frames)) {
						const n = t.count;
						lines.push('| ' + [storage, n, fmt(t.occupied / n), fmt(t.width / n), fmt(t.capacity / n),
							fmt(t.savedBytes / n), n ? t.firstCycles : '—', n > 1 ? fmt(t.laterCycles / (n - 1)) : '—'].join(' | ') + ' |');
					}
					continue;
				}
				const timer = kind === 'timer';
				lines.push('', (timer ? 'Initial timer await' : 'First child suspension') +
					' in function ' + site.function + ' at PC ' + site.pc + '. ' +
					(timer ? 'Timer-ready includes platform calls.' : 'Only actual platform calls are counted.'),
					'', '| Phase | First cycles | Later samples | Mean later cycles |', '|---|---:|---:|---:|');
				for (const [phase, t] of Object.entries(p.initial.timings)) {
					if (phase.startsWith('timer-') !== timer) continue;
					lines.push('| ' + [phase, fmt(t.firstCycles), t.later, fmt(t.laterCycles / t.later)].join(' | ') + ' |');
				}
			}
			for (const [path, b] of Object.entries(p.buffers)) if (b.samples)
				lines.push('', path + ' buffer reads (' + b.samples + ' samples) averaged ' +
					fmt(b.guard / b.samples) + ' cycles in the guard, ' + fmt(b.read / b.samples) +
					' in the read and ' + fmt(b.publish / b.samples) + ' in publication.');
		}
	}
	if (report.gates.length) {
		const limits = report.selectedLimits ?? selectedLimits(report.gates);
		lines.push('', '## Selected limits only', '', 'Met ' + limits.met + ' of ' + limits.total +
			' selected cycle limits. A case can have limits in more than one stage.',
			'', '| Stage | Met | Selected |', '|---|---:|---:|');
		for (const stage of limits.byStage)
			lines.push('| ' + [stage.stage, stage.met, stage.total].join(' | ') + ' |');
		lines.push('', '| Stage | Case | Limit (cycles) | Expected | Measured | Met |', '|---|---|---:|---:|---:|---|');
		for (const g of report.gates)
			lines.push('| ' + [g.stage, g.case, g.limit, fmt(g.expected), fmt(g.actual), g.met ? 'yes' : 'no'].join(' | ') + ' |');
	}
	renderRoadmap(lines, report.roadmap ?? roadmapCoverage(report.suites));
	for (const suite of report.suites) {
		lines.push('', '## ' + suite.name, '', 'Geometric mean of candidate/control ' + fmt(suite.geomean) +
			(suite.paired ? ' (ABBA).' : ' (single pair, unconfirmed).'));
		const { withoutLargestImprovement: single, withoutMapSet: groups } = suite.sensitivity ?? {};
		if (single || groups) {
			lines.push('', 'These alternative geometric means do not affect the verdict.');
			const show = (label, metric) => lines.push('- ' + label + ' — ' + fmt(metric.geomean) +
				' (' + metric.count + (metric.count === 1 ? ' case remaining).' : ' cases remaining).'));
			if (single) show('Without the largest relative improvement, ' + single.case, single);
			if (groups) show('Without all Map and Set cases', groups);
		}
		const row = suite.roundTime;
		if (row) lines.push('', 'Round time ' + pair(row.control.inclusive, row.candidate.inclusive) +
			' ms (' + signed(row.delta) + ' ms, ' + percent(row.percent) + ').' +
			(suite.name === 'main' ? ' The adaptive loop changes the amount of work per round.' : ''));
		for (const [name, floor] of Object.entries(suite.floors))
			lines.push('', name + ' ratios for ' + floor.count + ' cases ' + pair(floor.control, floor.candidate) + '.' + (floor.working ?
				' Without the hoisted cases, whose loops are nearly empty, ' + pair(floor.working.control, floor.working.candidate) +
				' for ' + floor.working.count + '.' : ''));
		if (Object.values(suite.cases).some(item => item.belowThreshold))
			lines.push('', '**Small repeated slowdowns** had nonoverlapping p10–p90 ranges in both orders. ' +
				'At least one increase was within ' + fmt(suite.noiseUs) + ' µs, so the steady regression flag stayed off.');
		lines.push('', 'Timings are inclusive medians with p10–p90. Positive changes are slower. Reference ratios use candidate cycles.',
			'', '| Case | Control (µs) | Candidate (µs) | Δ µs | Δ % | Cycles | C | C++ int | C++ double | Same types | Same types Clang | Round 1 (µs) | Review |',
			'|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
		for (const [name, item] of Object.entries(suite.cases)) {
			if (item === row || item.candidate.cycles === null) continue;
			const notes = [item.frequent && 'frequent', item.reportOnly && 'reference is a lower bound', item.flagged && 'regression', item.firstUse && 'first use',
				item.belowThreshold && '**small repeated slowdown**', item.unconfirmed && 'unconfirmed'].filter(Boolean);
			lines.push('| ' + [name, spread(item.control), spread(item.candidate), signed(item.delta), percent(item.percent), fmt(item.candidate.cycles),
				...floorNames.map(k => fmt(item.floors[k]?.candidate)), pair(item.control.round1, item.candidate.round1),
				notes.join(', ')].join(' | ') + ' |');
		}
		if (suite.unmeasured.length) lines.push('', 'Unmeasured ' + suite.unmeasured.join(', ') + '.');
	}
	return lines.join('\n') + '\n';
}
