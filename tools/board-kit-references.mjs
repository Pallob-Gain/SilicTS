// SilicTS C and C++ benchmark references. Project license not selected.
// One capture of a port in examples/benchmark/floors fills one column of the
// board report. A capture counts only with the exact case list of its suite.
import { parseCapture } from './board-kit-analysis.mjs';

export const REFERENCE_ROUNDS = 27;
const sizes = names => [8, 64, 256].flatMap(size => names.map(name => name + '-' + size));

// `forced` rows repeat an operation that SilicTS moves out of its loop. They
// have no SilicTS row, so they never enter a ratio.
export const referenceSuites = {
	main: {
		cases: ['empty-loop', 'direct-call', 'closure-call', 'method-call', 'class-field-read', 'class-field-write',
			'object-field-read', 'array-index-read', 'array-index-write', 'array-push-pop', 'array-for-of',
			'string-equals', 'string-switch-6', 'string-concat', 'map-get', 'buffer-index-read', 'buffer-readInt16LE',
			'class-allocation', 'json-parse', 'json-typed', 'array-map-inclusive', 'clock-read',
			'byte-scan', 'stepped-int16-sum', 'pcm-level'],
		forced: ['empty-loop', 'class-field-read', 'object-field-read', 'string-concat', 'map-get',
			'class-allocation', 'json-parse', 'json-typed'].map(name => name + '+forced'),
		roundTime: true, cxx: 'c++17',
	},
	extended: {
		cases: [...sizes(['map-set', 'set-add', 'map-get', 'map-has', 'set-has', 'map-for-of', 'set-for-of', 'map-keys-next']),
			'class-local-read', 'class-escaping-store',
			...[32, 128, 1024].flatMap(bytes => ['json-parse-' + bytes + 'B', 'json-typed-' + bytes + 'B']),
			'generator-for-of', 'async-for-await'],
		roundTime: true, cxx: 'c++20',
	},
	async: {
		cases: ['async-first-us', 'async-short-us', 'async-steady-us'], cxx: 'c++20',
		reportOnly: 'The references resume a small state machine or coroutine from a job queue. ' +
			'They have no Promise objects, no owner wake and no timer between rounds.',
	},
};

export const referenceVariants = {
	c: { column: 'c', source: '.c', defines: [] },
	'cpp-int': { column: 'cppInt', source: '.cpp', defines: [] },
	'cpp-double': { column: 'cppDouble', source: '.cpp', defines: ['VARY_DOUBLE_COUNTERS'] },
};

export function referenceSuite(name, variant) {
	if (!Object.hasOwn(referenceSuites, name)) throw new Error('Unknown reference suite ' + name);
	if (!Object.hasOwn(referenceVariants, variant)) throw new Error('Unknown reference variant ' + variant);
	return { ...referenceSuites[name], ...referenceVariants[variant] };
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
