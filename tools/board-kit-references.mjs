// SilicTS C and C++ benchmark references. Project license not selected.
// One capture of a port in examples/benchmark/floors fills one column of the
// board report. A capture counts only with the exact case list of its suite.
import { parseCapture } from './board-kit-analysis.mjs';
import { analyzeControl, controlJob } from './board-kit-controls.mjs';

export const REFERENCE_ROUNDS = 27;
const sizes = names => [8, 64, 256].flatMap(size => names.map(name => name + '-' + size));
const repeat = names => names.map(name => name + '+forced');
const hoistedMain = ['class-field-read', 'object-field-read', 'string-concat', 'map-get', 'class-allocation', 'json-parse', 'json-typed'];
const hoistedExtended = ['class-local-read', 'generator-for-of'];
const asyncCases = ['async-first-us', 'async-short-us', 'async-steady-us'];
const lowerBound = 'The references resume a small state machine or coroutine from a job queue. ' +
	'They have no Promise objects, no owner wake and no timer between rounds.';

// SilicTS moves the work of the `hoisted` cases out of their loops, and the
// plain rows do too. The `forced` rows repeat that work on every iteration.
// They have no SilicTS row, so they never enter a ratio.
// The images of this commit were disassembled for that.
const HOISTED_AT = '2b8ab33db';
export const referenceSuites = {
	main: {
		cases: ['empty-loop', 'direct-call', 'closure-call', 'method-call', 'class-field-read', 'class-field-write',
			'object-field-read', 'array-index-read', 'array-index-write', 'array-push-pop', 'array-for-of',
			'string-equals', 'string-switch-6', 'string-concat', 'map-get', 'buffer-index-read', 'buffer-readInt16LE',
			'class-allocation', 'json-parse', 'json-typed', 'array-map-inclusive', 'clock-read',
			'byte-scan', 'stepped-int16-sum', 'pcm-level'],
		hoisted: hoistedMain, forced: repeat(['empty-loop', ...hoistedMain]),
		roundTime: true, cxx: 'c++17',
	},
	extended: {
		cases: [...sizes(['map-set', 'set-add', 'map-get', 'map-has', 'set-has', 'map-for-of', 'set-for-of', 'map-keys-next']),
			'class-local-read', 'class-escaping-store',
			...[32, 128, 1024].flatMap(bytes => ['json-parse-' + bytes + 'B', 'json-typed-' + bytes + 'B']),
			'generator-for-of', 'async-for-await'],
		hoisted: hoistedExtended, forced: repeat(hoistedExtended),
		reportOnly: { cases: ['async-for-await'], reason: lowerBound },
		roundTime: true, cxx: 'c++20',
	},
	async: {
		cases: asyncCases, cxx: 'c++20', reportOnly: { cases: asyncCases, reason: lowerBound },
	},
};

// Stand-alone controls print CHECK lines, which board-kit-controls recomputes.
export const referenceControls = {
	vary: { cxx: 'c++17' },
	functions: { cxx: 'c++17', variants: ['cpp-int'] },
	calls: { cxx: 'c++17', variants: ['cpp-int'] },
	strings: { cxx: 'c++17' },
	dispatch: { cxx: 'c++17' },
	'json-rows': { cxx: 'c++17' },
	records: { cxx: 'c++17' },
	'typed-memory': { cxx: 'c++17' },
	'json-stringify': { cxx: 'c++17' },
	json: { variants: ['c'] },
};

export const referenceVariants = {
	c: { column: 'c', source: '.c', defines: [] },
	'cpp-int': { column: 'cppInt', source: '.cpp', defines: [] },
	'cpp-double': { column: 'cppDouble', source: '.cpp', defines: ['VARY_DOUBLE_COUNTERS'] },
};

function findSuite(name) {
	const suite = [referenceSuites, referenceControls].find(list => Object.hasOwn(list, name))?.[name];
	if (!suite) throw new Error('Unknown reference suite ' + name);
	return suite;
}

// Every port of one suite or control. Most have all three.
export function referenceVariantNames(name) {
	return findSuite(name).variants ?? Object.keys(referenceVariants);
}

export function referenceSuite(name, variant) {
	const suite = findSuite(name);
	if (!referenceVariantNames(name).includes(variant)) throw new Error('Unknown reference variant ' + variant);
	return { ...suite, ...referenceVariants[variant] };
}

// Image and capture names, such as main-cpp-int.
export function referenceId(name, variant) {
	referenceSuite(name, variant);
	return name + '-' + variant;
}

export function parseReferenceId(id) {
	for (const name of [...Object.keys(referenceSuites), ...Object.keys(referenceControls)])
		for (const variant of referenceVariantNames(name)) if (id === name + '-' + variant) return { name, variant };
	throw new Error('Unknown reference ' + id);
}

// Desktop runs have no cycle counter. They only prove the result checks.
export function readReference(bytes, name, variant, { desktop = false } = {}) {
	const { cases, forced = [], roundTime } = referenceSuite(name, variant);
	const id = name + ' ' + variant;
	const rows = Buffer.from(bytes).toString('utf8').split(/\r?\n/)
		.map(line => line.match(/\b(?:REFERENCE|BENCH|CYC|ROUNDEND) .*/)?.[0].trim()).filter(Boolean);
	let line = 0;
	const next = expected => {
		const row = rows[line++];
		if (row !== expected && !(expected.endsWith(' ') && row?.startsWith(expected) && row.length > expected.length))
			throw new Error('Reference ' + id + ' printed ' + (row ?? 'nothing') + ' instead of ' + expected.trim());
	};
	next('REFERENCE ' + id);
	for (let round = 1; round <= REFERENCE_ROUNDS; round++) {
		for (const key of [...cases, ...forced]) {
			next('BENCH ' + round + ' ' + key + ' ');
			if (!desktop) next('CYC ' + round + ' ' + key + ' ');
		}
		if (roundTime) next('BENCH ' + round + ' round-ms ');
		next('ROUNDEND ' + round);
	}
	if (line !== rows.length) throw new Error('Reference ' + id + ' printed extra samples');
	return parseCapture(bytes, { name, cases: [...cases, ...forced] });
}

export function referenceSource(name, variant) {
	return 'examples/benchmark/floors/' + name + referenceSuite(name, variant).source;
}

/** Board jobs for every variant of the selected suites and controls. */
export function referenceJobs(names) {
	if (!Array.isArray(names) || new Set(names).size !== names.length) throw new Error('Expected unique reference suites');
	return names.flatMap(name => referenceVariantNames(name).map(variant => {
		const reference = referenceId(name, variant), { cases, forced = [] } = referenceSuite(name, variant);
		const capture = cases ? { rounds: [2, REFERENCE_ROUNDS], prefix: 'BENCH', timeoutSec: 300,
			cases: [...cases, ...forced], final: 'ROUNDEND ' + REFERENCE_ROUNDS } : controlJob(name).capture;
		return { name: 'reference-' + reference, id: 'reference-' + reference, reference, standalone: true,
			source: referenceSource(name, variant), capture };
	}));
}

/** Read one board capture. Controls are checked against the kit's own results. */
export function analyzeReference(bytes, id) {
	const { name, variant } = parseReferenceId(id);
	if (Object.hasOwn(referenceSuites, name)) return readReference(bytes, name, variant);
	const run = analyzeControl(bytes, name), text = Buffer.from(bytes).toString('utf8');
	// All variants print the same results. Only the label tells them apart.
	const label = [...text.matchAll(/\bREFERENCE ([^\r\n]+)/g)].map(match => match[1].trim());
	if (label.length !== 1 || label[0] !== name + ' ' + variant)
		throw new Error('Capture belongs to another reference or lacks its label. Expected REFERENCE ' + name + ' ' + variant);
	if (!/\bCYC 27 /.test(text)) throw new Error('Reference ' + id + ' has no cycle counts');
	return run;
}

// A plain row of a hoisted case is an empty loop. It fits only while SilicTS
// still moves the work out. The loop does the work again when it costs more
// than half of the repeated reference above the empty loop. Loop alignment
// alone moves these times by up to two cycles.
function unhoistedCases(name, runs, forced) {
	const { cases, hoisted = [] } = referenceSuites[name];
	if (!cases.includes('empty-loop')) return [];
	return hoisted.filter(key => {
		const spent = runs.map(run => run.cases[key].cycles - run.cases['empty-loop'].cycles);
		const repeated = Object.entries(forced[key + '+forced']).map(([column, cycles]) => cycles - forced['empty-loop+forced'][column]);
		return Math.max(...spent) > Math.max(2, Math.min(...repeated) / 2);
	});
}

// Turn captures into the `floors` option of the analysis. `measured` maps each
// SilicTS suite to its runs. A different case set refuses the capture.
// Report-only rows keep their ratios but enter no mean. A hoisted case loses
// its ratio when a run shows that SilicTS repeats the work.
export function referenceFloors(captures, measured) {
	const floors = {}, forced = {}, controls = {}, reportOnly = {}, hoisted = [], unhoisted = [];
	for (const [id, run] of Object.entries(captures)) {
		const { name, variant } = parseReferenceId(id), suite = referenceSuite(name, variant);
		const { column } = suite;
		if (!suite.cases) {
			(controls[name] ??= {})[column] = Object.fromEntries(Object.entries(run.cases).map(([key, row]) => [key, row.cycles]));
			continue;
		}
		if (!Object.hasOwn(measured, name)) throw new Error('No SilicTS run for reference ' + id);
		const cases = Object.keys(measured[name][0].cases).filter(key => key !== 'round-ms' && !key.endsWith('+forced'));
		if (cases.length !== suite.cases.length || cases.some(key => !suite.cases.includes(key)))
			throw new Error('Reference ' + id + ' measures a different case set');
		for (const key of suite.cases) (floors[column] ??= {})[name + ':' + key] = run.cases[key].cycles;
		for (const key of suite.forced ?? []) ((forced[name] ??= {})[key] ??= {})[column] = run.cases[key].cycles;
		for (const key of suite.reportOnly?.cases ?? []) reportOnly[name + ':' + key] = suite.reportOnly.reason;
	}
	for (const name of Object.keys(forced)) {
		hoisted.push(...referenceSuites[name].hoisted.map(key => name + ':' + key));
		unhoisted.push(...unhoistedCases(name, measured[name], forced[name]).map(key => name + ':' + key));
	}
	for (const column of Object.values(floors)) for (const id of unhoisted) delete column[id];
	return { floors, forced, controls, reportOnly, hoisted, unhoisted, hoistedAt: HOISTED_AT };
}
