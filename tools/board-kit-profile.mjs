// SilicTS board diagnostics. Project license not selected.
// Diagnostics have their own images and never enter the uninstrumented timing sets.
import { parseCapture } from './board-kit-analysis.mjs';

const lastCase = {
	main: 'round-ms',
	extended: 'round-ms',
	async: 'async-steady-us',
	'async-handoff': 'async-handoff-us',
	'async-controls': 'async-native-rt-us',
};
const outcomes = ['repeat-fast', 'repeat-general', 'new-site', 'turn', 'completion', 'suspended',
	'capacity', 'budget', 'ready-job', 'pending', 'rejected', 'string', 'unsupported'];
const phases = ['consume', 'prune', 'release', 'between-jobs', 'collector', 'storage', 'pick',
	'handoff-pick', 'handoff-active'];
const paths = ['index', 'data-view', 'register', 'general'];

export function diagnosticJob(entry) {
	if (!Object.hasOwn(lastCase, entry) || typeof entry !== 'string') throw new Error('Unknown diagnostic entry');
	// The memory line precedes the counters. Wait for the last complete timing row.
	const after = 'BENCH 26 ' + lastCase[entry] + ' ';
	const name = 'profile-' + entry;
	return { entry, name, id: name, capture: { rounds: [2, 26], timeoutSec: 360,
		script: [{ at: after, send: 'profile' }], final: 'Await phase=handoff-active count=' } };
}

function check(ok) {
	if (!ok) throw new Error('Missing or inconsistent diagnostic counters');
}

function counter(text) {
	const value = Number(text);
	check(Number.isSafeInteger(value) && value >= 0);
	return value;
}

function physicalMemory(line) {
	const match = /^Physical memory bytes: internal_free=(\d+) largest=(\d+) minimum=(\d+) psram_free=(\d+) main_stack_min_free=(\d+)\r?$/m.exec(line);
	check(match);
	const [free, largest, minimum, psramFree, stackFree] = match.slice(1).map(counter);
	check(minimum <= free && largest <= free);
	return { free, largest, minimum, psramFree, stackFree };
}

// Heap minimum and stack watermark are measured by the device. PSRAM
// has no watermark in this protocol, so report only observed samples.
export function workloadMemory(bytes) {
	const text = Buffer.from(bytes).toString('utf8');
	check(!/console\.error|uncaught|profile counters reset/i.test(text));
	const rows = text.split(/\r?\n/).filter(line => line.includes('Physical memory bytes:'))
		.map(line => physicalMemory(line.slice(line.indexOf('Physical memory bytes:'))));
	check(rows.length >= 2);
	const min = key => rows.reduce((n, row) => Math.min(n, row[key]), Infinity);
	return { samples: rows.length, minInternalFree: min('minimum'), minStackFree: min('stackFree'),
		minSampledPsramFree: min('psramFree'), finalInternalFree: rows.at(-1).free };
}

export function analyzeProfile(bytes, entry) {
	const job = diagnosticJob(entry);
	const text = Buffer.from(bytes).toString('utf8');
	check(!/console\.error|uncaught|profile counters reset/i.test(text));
	const after = job.capture.script[0].at;
	const start = text.indexOf(after);
	const memory = text.indexOf('Physical memory bytes:');
	check(start >= 0 && memory > start && memory === text.lastIndexOf('Physical memory bytes:'));
	// The scheduler can start another round before reading the command.
	// Validate the complete rounds, without using their times for speed comparisons.
	parseCapture(bytes, { name: entry, final: after.trim(), cases: entry === 'async-controls' ? ['async-alternating-us', lastCase[entry]] : [lastCase[entry]] });
	const result = { outcomes: {}, phases: {}, buffers: {} };
	result.memory = physicalMemory(text.slice(memory));
	const lines = text.split(/\r?\n/).filter(line => line.includes('Await ') || line.includes('Buffer path='));
	let row = 0;
	for (const path of paths) {
		const m = /Buffer path=([\w-]+) calls=(\d+) samples=(\d+) guard_cycles=(\d+) read_cycles=(\d+) publish_cycles=(\d+)$/.exec(lines[row++]);
		check(m && m[1] === path);
		const [calls, samples, guard, read, publish] = m.slice(2).map(counter);
		check(samples <= Math.ceil(calls / 64) && (samples || !(guard || read || publish)));
		result.buffers[path] = { calls, samples, guard, read, publish };
	}
	for (const expected of outcomes) {
		const m = /Await outcome=([\w-]+) count=(\d+)$/.exec(lines[row++]);
		check(m && m[1] === expected);
		result.outcomes[expected] = counter(m[2]);
	}
	for (const expected of phases) {
		const m = /Await phase=([\w-]+) count=(\d+) cycles=(\d+)$/.exec(lines[row++]);
		check(m && m[1] === expected);
		const count = counter(m[2]), cycles = counter(m[3]);
		check(count || !cycles);
		result.phases[expected] = { count, cycles };
	}
	check(lines.length === row && text.indexOf('Buffer path=') > memory);
	const pick = result.phases['handoff-pick'], active = result.phases['handoff-active'];
	check(pick.count === active.count && pick.cycles <= active.cycles &&
		pick.count <= result.phases.pick.count && pick.cycles <= result.phases.pick.cycles);
	// Only step() in the isolated entry supplies a meaningful denominator.
	// "pick" includes unrelated work and "between-jobs" includes timer sleep.
	if (entry === 'async-handoff') {
		result.pickShare = active.cycles ? pick.cycles / active.cycles : null;
	}
	return result;
}
