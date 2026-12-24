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

function jsonRows(round) {
	// Only the last of the 32 rows survives the timed loop.
	const id = round * 32 + 31;
	const check = Array.from('unit-' + id).reduce((sum, c, i) => sum + c.charCodeAt(0) * (i + 1), id * 2 + 1);
	return { 'raw-rotated': check, 'raw-ordered': check, 'typed-ordered': check };
}

function jsonStringify(round) {
	function check(name) {
		const texts = Array.from({ length: 32 }, (_, i) => {
			const id = round * 32 + i;
			return JSON.stringify({ id, name: name(id), on: i % 2 === 1 });
		});
		return Array.from(texts[31]).reduce((sum, c, i) => sum + c.charCodeAt(0) * (i % 8 + 1), texts.join('').length * 1000);
	}
	return { 'stringify-plain': check(id => 'unit-' + id), 'stringify-escaped': check(id => 'unit "' + id + '"\n') };
}

function records(round) {
	// The last 64 of 512 records remain in the ring, in slot order.
	const kept = Array.from({ length: 64 }, (_, slot) => {
		const i = 448 + slot;
		return { id: i + round, name: 'entry-' + (round * 16 + i % 16), x: i * 2, y: round };
	});
	const create = kept.reduce((sum, { id, name, x, y }, i) => sum + id + name.length * (i + 1) + name.charCodeAt(6) + x + y, 0);
	let read = 0, dispatch = 0;
	for (let i = 0; i < 1024; i++) {
		const entry = kept[(round + i * 5) % 64];
		read += entry.id + entry.name.length + entry.x;
	}
	for (let i = 0; i < 1536; i++) {
		const n = i % 48, k = i % 8;
		dispatch += [n + round + k, (n + 1) ** 2 - k, (n + round) * 2 + k * 3][(n + Math.floor(n / 4) + round) % 3];
	}
	return { 'record-create-nested': create, 'record-read-nested': read, 'interface-dispatch': dispatch };
}

function typedMemory(round) {
	const source = Array.from({ length: 1024 }, (_, i) => (i * 31 + round) % 256);
	const total = () => source.reduce((sum, value, i) => sum + value * (i % 16 + 1), 0);
	for (let pass = 0; pass < 64; pass++) source[pass * 3] = (pass + round) % 256;
	const set = total();
	for (let pass = 0; pass < 8; pass++) source[pass * 5] = (pass * 7 + round) % 256;
	// The last change precedes the last pass, so the copy holds every change.
	const copy = total();
	let sum = 0;
	for (let pass = 0; pass < 8; pass++) {
		source[pass * 7] = (pass * 11 + round) % 256;
		sum += source.reduce((a, b) => a + b, 0);
	}
	const steps = Array.from({ length: 512 }, (_, i) => i);
	// Group the step numbers by key instead of replaying the collection.
	function updates(factor, offset, size, weight) {
		let check = 0;
		for (let key = 0; key < size; key++)
			check += 1 + weight(key) * steps.filter(i => (i * factor + round * offset) % size === key).reduce((a, b) => a + b, 0);
		return check;
	}
	function repeats(factor, offset, size) {
		let check = 0;
		for (let key = 0; key < size; key++)
			check += 1 + steps.filter(i => (i * factor + round * offset) % size === key).slice(1).reduce((a, b) => a + b, 0);
		return check;
	}
	return {
		'u8-set-1024': set, 'u8-copy-loop-1024': copy, 'u8-sum-1024': sum,
		'map-int-update': updates(37, 11, 128, key => key % 8),
		'set-int-update': repeats(53, 7, 128),
		'map-string-update': updates(37, 11, 64, key => (round * 64 + key) % 10 % 8),
		'set-string-update': repeats(53, 7, 64),
	};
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

// The inputs of functions.ts keep one change of every earlier round.
function functions(round) {
	const f = Math.fround, count = 256, sum = (list, value = x => x) => list.reduce((total, x) => total + value(x), 0);
	const ints = [], order = [], floats = [], points = [], items = [], holes = [], bytes = [], grid = [];
	for (let i = 0; i < count; i++) {
		ints.push(i * 7 % 97);
		order.push(i * 2);
		floats.push(i / 2);
		points.push(i);
		items.push({ id: i, name: i % 3 ? 'left' : 'right', on: i % 2 === 0 });
		holes.push(i % 4 ? i : undefined);
		bytes.push(i * 31 & 255);
		if (i < 16) grid.push(Array.from({ length: 16 }, (_, j) => i * 2 + j));
	}
	for (let r = 1; r <= round; r++) {
		ints[r] = r * 3;
		order[r * 4] = r;
		order.sort((a, b) => a - b);
		floats[r] = r * 2;
		points[r] = r * 4;
		items[r * 2].name = r % 2 ? 'left' : 'none';
		holes[r * 4] = r;
		bytes[r] = r;
		grid[r % 16][r % 7] = r * 3;
	}
	let text = '', csv = [];
	for (let i = 0; i < count; i++) {
		text += (i + round) % 5 === 2 ? ' ' : 'a';
		if (i < 64) csv.push(i * 7 + round);
	}
	const spaces = [...text].flatMap((c, i) => c === ' ' ? [i] : []);
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc = (crc ^ byte) >>> 0;
		for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1 ^ 0xedb88320) >>> 0 : crc >>> 1;
	}
	let cells = 0;
	for (let i = 0; i < 16; i++) for (let j = 0; j < 16; j++) cells += grid[i][j] * grid[j][i];
	const names = Array.from({ length: 16 }, (_, i) => 'key' + i);

	// Five passes, one of them untimed. Some cases carry state between passes.
	const five = run => run() + run() + run() + run() + run();
	let shared = 0, mode = 0, integral = 0, last = 0;
	const ring = [];
	function control() {
		let value = 0;
		for (let i = 0; i < count; i++) {
			const error = f(10 + round - value);
			integral = f(integral + f(error * 0.25));
			const change = f(f(0.0625 * f(error - last)) / 0.25);
			last = error;
			value = Math.max(-100, Math.min(100, f(f(f(1.25 * error) + f(0.125 * integral)) + change)));
		}
		return Math.trunc(f(value * 1000));
	}
	function wave() {
		let total = 0;
		for (let i = 0; i < count; i++) total = f(total + f(f(Math.sin(f(i * f(0.1)))) + 1));
		return Math.trunc(total);
	}
	function floors() {
		let total = 0;
		for (let i = 0; i < count; i++) total = f(total + f(Math.floor(f(i * f(0.3))) + Math.abs(i - 20)));
		return Math.trunc(total);
	}
	return {
		'char-code': 5 * spaces.length,
		'char-of': 5 * (count - spaces.length),
		'char-index': 5 * (count - spaces.length),
		'char-search': 5 * sum(spaces),
		'char-build': 5 * (64065 + (63 + round) % 26),
		'format-ints': 5 * sum(Array.from({ length: 64 }, (_, i) => `v=${i + round} t=${i * 10}`.length)),
		'slice': 5 * sum(Array.from({ length: 64 }, (_, i) => Number(text.slice(i, i + 4) === 'aaaa'))),
		'split-parse': 5 * sum(csv),
		'join': 5 * names.join(',').length,
		'list-of': 5 * sum(ints),
		'list-index': 5 * Math.trunc(sum(floats)),
		'points-of': 5 * Math.trunc(sum(points, x => x * 0.5)),
		'items-of': 5 * sum(items, item => item.on && item.name === 'left' ? item.id : 0),
		'optional-of': 5 * sum(holes, x => x ?? 1),
		'matrix-cell': 5 * cells,
		'crc-byte': 5 * (crc >>> 8),
		'for-each': 5 * sum(ints),
		'reduce': 5 * sum(ints),
		'filter': 5 * ints.filter(x => x > 40).length,
		'find-index': -5,
		'some': 0,
		'push-list': 5 * count,
		'map-string': 5 * 16 * sum(names, name => name.length + round),
		'sort': 5 * (order[0] + order[128] * 1000),
		'state-string': five(() => {
			let runs = 0;
			for (let i = 0; i < count; i++) {
				if (mode === 1) runs++;
				mode = (mode + 1) % 3;
			}
			return runs;
		}),
		'module-add': five(() => shared += count * (count - 1) / 2),
		'pid-step': five(control),
		'ring-push': 5,
		'ring-mean': five(() => {
			// The last 64 of 256 values stay in the ring.
			for (let i = 0; i < 64; i++) ring[i] = 192 + i + round;
			return Math.trunc(4 * f(sum(ring) / 64));
		}),
		'sine': 5 * wave(),
		'floor-abs': 5 * floors(),
		'try-catch': 5 * count * (count - 1) / 2,
		'wide-sum': 5 * sum(Array.from({ length: count }, (_, i) => i * i)),
	};
}

// Each form of a loop or a call has the same result.
function asyncParity(round) {
	const f = Math.fround, count = 256, bytes = [], floats = [], items = [];
	for (let i = 0; i < count; i++) {
		bytes.push(i * 7 + 3 & 255);
		floats.push(i % 17 - 8);
		items.push({ id: i, on: i % 3 === 0 });
	}
	for (let r = 1; r <= round; r++) {
		bytes[r] = floats[r] = r;
		items[r * 2].on = r % 2 === 0;
	}
	let total = 0, integral = 0, last = 0;
	for (const error of floats) {
		integral = f(integral + f(error * 0.25));
		const change = f(f(0.0625 * f(error - last)) / 0.25);
		last = error;
		total = f(total + Math.max(-100, Math.min(100, f(f(f(1.25 * error) + f(0.125 * integral)) + change))));
	}
	const sum = list => list.reduce((a, b) => a + b, 0), steps = count * (count - 1) / 2;
	const forms = (name, last, value) => Object.fromEntries(['sync', 'async', last].map(form => [name + '-' + form, value]));
	return {
		...forms('bytes', 'waited', 4 * sum(bytes)),
		...forms('control', 'waited', Math.trunc(f(total * 100))),
		...forms('records', 'waited', sum(items.filter(item => item.on).map(item => item.id))),
		...forms('text', 'waited', sum(items.map(item => ('v=' + item.id).length))),
		'value-await': round + steps,
		...forms('function', 'await', round + 2 * count),
		...forms('record', 'await', round + 2 * steps),
		...forms('method', 'await', round + steps),
		'function-tried': round + 2 * count,
		'value-await-tried': round + steps,
		'value-await-finally': round + steps + count,
		'function-await-tried': round + 2 * count,
		'record-await-tried': round + 2 * steps,
		'method-await-tried': round + steps,
	};
}

const checks = { strings, functions, 'async-parity': asyncParity, vary, dispatch, ownership, records, 'json-rows': jsonRows, 'json-stringify': jsonStringify,
	'typed-memory': typedMemory, json, keys, growth, 'growth-memory': growthMemory };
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
