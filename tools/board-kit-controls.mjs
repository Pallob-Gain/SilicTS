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

// Rebuild the messages of json.ts and floors/json.c from the round number.
function json(round) {
	const names = (length, unit) => Array.from({ length: 16 }, (_, i) => {
		const text = String.fromCharCode(97 + (round + i) % 26);
		return (text + unit.repeat(Math.floor((length - 1) / unit.length))).padEnd(length, 'z');
	});
	const devices = list => list.map((name, i) => ({ id: (round * 16 + i) * 37 - 900, name, on: i % 2 === 1 }));
	const check = (total, text) => [...text].reduce((sum, c) => Math.imul(sum, 31) + c.charCodeAt(0) | 0, total);
	const encode = rows => {
		const texts = Array.from({ length: 64 }, (_, i) => JSON.stringify(rows(i)));
		return check(texts.reduce((sum, text) => sum + text.length, 0), texts[63]);
	};
	const decode = rows => check(4 * rows.reduce((sum, row) => sum + row.id, 0), rows[15].name);
	const short = names(4, 'unit'), lists = { '32B': short, '128B': names(100, 'sensor-'), '1024B': names(996, 'telemetry ') };
	const suite = (prefix, run) => Object.entries(lists).map(([size, list]) => [prefix + size, run(devices(list))]);
	const each = rows => encode(i => rows[i & 15]);
	return Object.fromEntries([
		...suite('json-encode-', each),
		['json-encode-escaped', each(devices(names(100, 'say "hi"\n\tC:\\tmp ')))],
		['json-encode-literal', encode(i => ({ id: round * 100 + i, name: short[i & 15], on: i % 2 === 1 }))],
		...suite('json-decode-', decode),
	]);
}

const checks = { strings, vary, dispatch, ownership, json };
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
