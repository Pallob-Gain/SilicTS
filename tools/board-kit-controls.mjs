// SilicTS stand-alone benchmark checks. Project license not selected.
// These entries did not exist at the NG1 pin. Keep their samples out of ABBA.
import { parseCapture } from './board-kit-analysis.mjs';

function vary(round) {
	const slot = (round - 1) % 4, phase = (round - 1) % 3;
	let stack = [0, 3, 17, 64][slot];
	for (let i = 0; i < 1024; i++) stack += (i * 7) ^ round;
	return {
		'array-push-pop-vary': stack,
		'string-equals-vary': [256, 128, 384][phase],
		'clock-read-vary': [2000, 4000, 8000, 16000][slot],
		'map-for-of-vary': 512 * ([8, 64, 256][phase] - 1 + round),
		'generator-for-of-vary': 256 * ([4, 16, 256][phase] - 1),
	};
}

function strings(round) {
	function check(format) {
		const first = (round * 37) % 1000;
		let size = 0, last;
		for (let i = first; i < first + 768; i++) {
			last = 'v=' + format(i);
			size += last.length;
		}
		return Array.from(last).reduce((sum, c) => sum + c.charCodeAt(0), size * 100);
	}
	return {
		'string-equals-changing': 256,
		'string-equals-changing-equal': 768,
		'string-equals-changing-prefix': 0,
		'string-equals-changing-collision': 0,
		'string-builder': (97 + round % 2) * 24 + round * 2,
		'label-format-int': check(i => i % 1000),
		'label-format-double': check(i => i / 2),
	};
}

function dispatch() {
	return { 'message-dispatch-if': 31968, 'message-dispatch-switch': 31968 };
}

function ownership(round) {
	// Compute the expected sums independently of the device's closed forms.
	let mixed = 0, repeat = 0, conditional = 0, grouped = 0;
	for (let i = 0; i < 128; i++) {
		const x = i + round, y = i * 3 + round * 2 + 1;
		mixed += x - y;
		repeat += 2 * (x + y);
		grouped += x + y + 4;
		conditional += i % 2 ? y : 2 * (x + y);
	}
	return { 'ownership-mixed': mixed, 'ownership-repeat': repeat, 'ownership-conditional': conditional,
		'ownership-grouped': grouped };
}

function keys(round) {
	const totals = {};
	for (const size of [8, 64]) {
		const passes = 512 / size, sum = size * (size - 1) / 2;
		// The first query counts from its insertion index.
		const add = (name, check) => totals[name + '-' + size] = check;
		add('id-set', size);
		add('id-add', size);
		add('id-get', passes * sum);
		add('id-get-miss', 1536);
		add('id-has', 256);
		add('id-count', passes);
		add('name-set', size);
		add('name-add', size);
		add('name-get', passes * sum);
		add('name-has', 256);
		add('name-count', passes);
		let length = 0, mixed = 0, even = 0;
		for (let i = 0; i < size; i++) {
			const id = ((i * 37 + round) & (size - 1)) * 31 + 100;
			// name-count adds one per pass to every insertion index.
			if (i + passes > passes) length += ('sensor-' + id).length;
			const key = i * 7919 + round;
			for (let p = 0; p < passes; p++) mixed += i < p ? i : key & 255;
			if (key % 2 === 0) even++;
		}
		add('name-each', passes * length);
		add('map-each', mixed);
		add('set-each', passes * even);
		// The last pass leaves the row index plus passes - 1.
		add('dense-replace', 2 * size + passes - 2);
		add('dense-readd', size);
		add('id-replace', size + passes - 1);
	}
	return totals;
}

function growth() {
	const totals = {};
	for (const size of [64, 256, 1024, 4096]) for (const kind of ['words', 'doubles', 'names']) {
		totals[kind + '-grow-' + size] = size;
		totals[kind + '-refill-' + size] = size - 1;
	}
	return totals;
}

// The samples of this control are bytes.
function growthMemory() {
	const totals = {};
	for (const size of [64, 256, 1024, 4096]) for (const kind of ['words', 'doubles', 'names']) {
		for (const part of ['internal-peak', 'internal-held', 'internal-block', 'external-peak', 'external-held'])
			totals[[kind, size, part].join('-')] = size;
	}
	return totals;
}

const checks = { strings, vary, dispatch, ownership, keys, growth, 'growth-memory': growthMemory };
export function controlJob(entry) {
	if (typeof entry !== 'string' || !Object.hasOwn(checks, entry)) throw new Error('Unknown stand-alone control');
	const name = 'control-only-' + entry;
	return { entry, name, id: name, standalone: true, capture: { rounds: [2, 27], prefix: 'BENCH', timeoutSec: 300,
		cases: Object.keys(checks[entry](1)), final: 'ROUNDEND 27' } };
}

// Validate all results, including the two excluded timing rounds. A comparison
// can otherwise look faster simply because an operation no longer ran.
export function analyzeControl(bytes, entry) {
	const { capture } = controlJob(entry);
	const text = Buffer.from(bytes).toString('utf8');
	const invalid = () => { throw new Error('Inconsistent benchmark samples for ' + entry); };
	if (/console\.error|uncaught/i.test(text)) invalid();
	const rows = text.split(/\r?\n/).filter(line => /\b(?:BENCH|CHECK|ROUNDEND) /.test(line));
	let line = 0;
	for (let i = 1; i <= 27; i++) {
		for (const [key, expected] of Object.entries(checks[entry](i))) {
			const prefix = i + ' ' + key + ' ';
			const sample = rows[line++]?.split(/\bBENCH /);
			if (sample?.length !== 2 || !sample[1].startsWith(prefix) || !(Number(sample[1].slice(prefix.length)) >= 0) ||
				rows[line++]?.split(/\bCHECK /)[1] !== prefix + expected) invalid();
			if (entry === 'ownership' && Number(sample[1].slice(prefix.length)) <= 0) invalid();
		}
		if (rows[line++]?.split(/\bROUNDEND /)[1] !== String(i)) invalid();
	}
	if (line !== rows.length) invalid();
	return parseCapture(bytes, { name: entry, cases: capture.cases });
}
