// SilicTS timing coverage. Project license not selected.
// Original per-stage cycle limits from docs/plans/native-gap-analysis.md.
// A shared case retains each stage's own limit. The selected session gates
// and the production verdict are computed separately in board-kit-analysis.
const limits = {
	NG1: {
		'main:empty-loop': 26, 'main:closure-call': 26, 'main:direct-call': 30, 'main:method-call': 30,
		'main:class-field-read': 30, 'main:object-field-read': 30, 'main:class-field-write': 48,
		'main:buffer-index-read': 24, 'main:buffer-readInt16LE': 36, 'main:string-switch-6': 50,
		'main:map-get': 32, 'main:class-allocation': 30, 'main:json-typed': 30, 'extended:class-local-read': 16,
	},
	NG2: {
		'extended:map-set-256': 2160, 'extended:set-add-256': 1440, 'extended:map-set-8': 6000,
		'extended:class-escaping-store': 1850, 'extended:json-parse-128B': 7300, 'extended:json-parse-1024B': 11000,
	},
	NG3: {
		'main:array-push-pop': 60, 'main:clock-read': 330, 'main:string-equals': 90,
		'extended:generator-for-of': 36, 'extended:map-for-of-256': 530, 'async:async-steady-us': 590,
	},
	NG4: {
		'async:async-first-us': 5000, 'async:async-short-us': 500, 'async:async-steady-us': 300,
		'extended:async-for-await': 2000,
	},
	NG5: { 'main:string-equals': 40, 'main:string-concat': 120 },
	NG6: { 'extended:class-escaping-store': 400, 'extended:class-local-read': 10 },
	NG7: {
		'main:array-index-read': 9, 'main:array-index-write': 8.4, 'main:array-for-of': 12,
		'main:array-push-pop': 36, 'main:array-map-inclusive': 94,
		'extended:map-set-256': 450, 'extended:set-add-256': 350, 'extended:map-set-8': 1620, 'extended:set-add-8': 1340,
		// 2.5 times the original C floors of 20.1, 16.3 and 17.3 cycles.
		'extended:map-get-256': 50.25, 'extended:map-has-256': 40.75, 'extended:set-has-256': 43.25,
		'extended:map-for-of-256': 25, 'extended:set-for-of-256': 15, 'extended:map-keys-next-256': 100,
	},
	NG8: {
		'async:async-steady-us': 130, 'async:async-short-us': 210, 'extended:async-for-await': 500,
		'async:async-first-us': 1900, 'extended:generator-for-of': 16,
	},
	NG9: {
		'extended:json-typed-32B': 1300, 'extended:json-parse-32B': 2800, 'extended:json-typed-128B': 2800,
		'extended:json-parse-1024B': 8000, 'extended:json-typed-1024B': 7500,
	},
	NG10: { 'extended:class-escaping-store': 150 },
};

// COM8 C reference times used in docs/plans/design/wave1-es3c28p.md.
// These three estimates are not same-build C references or cycle limits.
const estimates = { 'byte-scan': 0.018, 'stepped-int16-sum': 0.068, 'pcm-level': 19.8 };

// Typed stringify aims at 1.5 times the C reference in floors/json.c. These
// cycles per message come from an instruction-level simulation of its speed
// build, so no board reading can meet or miss a limit derived from them. A
// session that also runs that program compares with its measured cycles.
const STRINGIFY_GOAL = 1.5;
const simulatedReferences = {
	'json:json-encode-32B': 1532, 'json:json-encode-128B': 2045, 'json:json-encode-1024B': 6410,
	'json:json-encode-escaped': 5063, 'json:json-encode-literal': 1525,
};

// Stand-alone controls have one image, so their readings are the candidate.
export function roadmapCoverage(suites, controls = {}, references = {}) {
	const named = new Map(Object.entries(controls).map(([name, { cases }]) =>
		[name, Object.fromEntries(Object.entries(cases).map(([key, row]) => [key, { candidate: row }]))]));
	for (const suite of suites) named.set(suite.name, suite.cases);
	const byStage = Object.entries(limits).map(([stage, targets]) => {
		const rows = Object.entries(targets).map(([id, limit]) => {
			const [suite, key] = id.split(':');
			const cycles = named.get(suite)?.[key]?.candidate.cycles;
			const actual = Number.isFinite(cycles) && cycles > 0 ? cycles : null;
			return { case: id, actual, limit, met: actual === null ? null : actual <= limit };
		});
		return { stage, met: rows.filter(row => row.met).length,
			measured: rows.filter(row => row.actual !== null).length, total: rows.length, rows };
	});
	// A C reference measured with the same tools replaces an old estimate.
	const historical = [], referenced = [];
	for (const [key, estimateUs] of Object.entries(estimates)) {
		const row = named.get('main')?.[key], actualUs = row?.candidate.inclusive;
		const ratio = row?.floors?.c?.candidate;
		if (Number.isFinite(ratio)) referenced.push({ case: key, ratio, goal: 3, met: ratio <= 3 });
		else if (Number.isFinite(actualUs) && actualUs > 0)
			historical.push({ case: key, estimateUs, actualUs, ratio: actualUs / estimateUs, met: actualUs <= 3 * estimateUs });
	}
	const simulated = [];
	for (const [id, reference] of Object.entries(simulatedReferences)) {
		const [suite, key] = id.split(':');
		const actual = named.get(suite)?.[key]?.candidate.cycles;
		if (!Number.isFinite(actual) || actual <= 0) continue;
		const ratio = actual / references[suite]?.c?.[key];
		if (Number.isFinite(ratio)) referenced.push({ case: id, ratio, goal: STRINGIFY_GOAL, met: ratio <= STRINGIFY_GOAL });
		else simulated.push({ case: id, reference, actual, ratio: actual / reference });
	}
	return { byStage, historical, referenced, simulated };
}
