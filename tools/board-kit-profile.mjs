// SilicTS board diagnostics. Project license not selected.
// Diagnostics have their own images and never enter the uninstrumented timing sets.
import { parseCapture } from './board-kit-analysis.mjs';

const lastCase = {
	main: 'round-ms',
	extended: 'round-ms',
	async: 'async-steady-us',
	'async-handoff': 'async-handoff-us',
	'async-controls': 'async-native-rt-us',
	'async-native': 'async-native-rt-us',
};
const outcomes = ['repeat-fast', 'repeat-general', 'new-site', 'turn', 'completion', 'suspended',
	'capacity', 'budget', 'ready-job', 'pending', 'rejected', 'string', 'unsupported'];
const phases = ['consume', 'prune', 'release', 'between-jobs', 'collector', 'storage', 'pick',
	'handoff-pick', 'handoff-active'];
const initial = ['decline', 'spill', 'child-park', 'parent-park', 'child-platform',
	'child-restore', 'child-entry', 'timer-ready', 'timer-platform'];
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

function privateFrames(next, site) {
	const frames = {};
	let registers;
	for (const kind of ['shared', 'separate']) {
		const m = /Await frames=(\w+) count=(\d+) occupied=(\d+) width=(\d+) capacity=(\d+) saved_bytes=(\d+) first_cycles=(\d+) later_cycles=(\d+)$/.exec(next());
		check(m && m[1] === kind);
		const [count, occupied, width, capacity, savedBytes, firstCycles, laterCycles] = m.slice(2).map(counter);
		if (count) {
			registers ??= width / count;
			check(site && Number.isInteger(registers) && registers >= 1 && registers <= 256 &&
				width / count === registers && occupied <= width && width <= capacity &&
				(count > 1 || !laterCycles));
		} else check(!(occupied || width || capacity || savedBytes || firstCycles || laterCycles));
		frames[kind] = { count, occupied, width, capacity, savedBytes, firstCycles, laterCycles };
	}
	check(Boolean(site) === (registers !== undefined));
	return frames;
}

function initialAwaits(next) {
	const sites = {}, timings = {};
	for (const kind of ['child', 'timer', 'private']) {
		const m = /Await site=(\w+) (?:none|function=(\d+) pc=(\d+))$/.exec(next());
		check(m && m[1] === kind);
		sites[kind] = m[2] === undefined ? null : { function: counter(m[2]), pc: counter(m[3]) };
		check(!sites[kind] || (sites[kind].function < 4096 && sites[kind].pc < 65536));
	}
	for (const phase of initial) {
		const m = /Await initial=([\w-]+) first=([01]) first_cycles=(\d+) later=(\d+) later_cycles=(\d+)$/.exec(next());
		check(m && m[1] === phase);
		const [first, firstCycles, later, laterCycles] = m.slice(2).map(counter);
		check((first || !firstCycles) && (later || !laterCycles));
		timings[phase] = { firstCycles: first ? firstCycles : null, later, laterCycles };
	}
	// A platform call can be absent even when the child or timer ran.
	// Keep first-observation membership separate from later samples.
	const subset = (name, base) => {
		const a = timings[name], b = timings[base];
		check((a.firstCycles === null || b.firstCycles !== null) && a.later <= b.later);
	};
	for (const [kind, base] of [['child', 'child-park'], ['timer', 'timer-ready']]) {
		const t = timings[base];
		check(sites[kind] ? t.firstCycles !== null : t.firstCycles === null && !t.later);
	}
	for (const phase of ['decline', 'spill']) {
		subset(phase, 'child-park');
		subset('child-park', phase);
	}
	subset('parent-park', 'child-park');
	subset('child-restore', 'child-park');
	subset('child-entry', 'child-restore');
	subset('child-platform', 'child-restore');
	subset('timer-platform', 'timer-ready');
	const part = timings['timer-platform'], whole = timings['timer-ready'];
	check((part.firstCycles ?? 0) <= (whole.firstCycles ?? 0) && part.laterCycles <= whole.laterCycles);
	return { sites, timings, frames: privateFrames(next, sites.private) };
}

function physicalMemory(line) {
	const match = /^Physical memory bytes: internal_free=(\d+) largest=(\d+) minimum=(\d+) psram_free=(\d+) main_stack_min_free=(\d+)\r?$/m.exec(line);
	check(match);
	const [free, largest, minimum, psramFree, stackFree] = match.slice(1).map(counter);
	check(minimum <= free && largest <= free);
	return { free, largest, minimum, psramFree, stackFree };
}

// Each task prints its own lowest free stack. A task without a line in this
// output, such as a driver task, stays unmeasured.
const stackLines = [[/\bNetwork worker (\d+) minimum free stack=(\d+) bytes/, 'network '],
	[/\bFinished fn=(\d+) stack=\d+ minimum free=(\d+)/, 'thread '], [/\b(Touch) worker minimum_free_stack_bytes=(\d+)/, '']];

/** Codec descriptors that ran dry. The driver reports them when playback drains. */
export function missedRefills(bytes) {
	const rows = [...Buffer.from(bytes).toString('utf8').matchAll(/\bPCM TX missed (\d+) descriptor refills/g)];
	return rows.reduce((sum, row) => sum + counter(row[1]), 0);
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
	const threadStacks = {};
	for (const line of text.split(/\r?\n/)) for (const [pattern, prefix] of stackLines) {
		const match = pattern.exec(line);
		if (!match) continue;
		const name = prefix + match[1].toLowerCase();
		threadStacks[name] = Math.min(threadStacks[name] ?? Infinity, counter(match[2]));
	}
	return { samples: rows.length, minInternalFree: min('minimum'), minStackFree: min('stackFree'),
		minSampledPsramFree: min('psramFree'), finalInternalFree: rows.at(-1).free,
		minSampledLargestBlock: min('largest'), threadStacks };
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
	const timings = parseCapture(bytes, { name: entry, final: after.trim(),
		cases: entry === 'async-controls' ? ['async-alternating-us', lastCase[entry]] : [lastCase[entry]],
		unmeasured: entry === 'async-controls' ? [lastCase[entry]] : [] });
	const result = { outcomes: {}, phases: {}, buffers: {} };
	if (entry === 'async-native') {
		// This isolated image has exactly one native request per sample.
		// Keep worker initialization separate from warm round trips.
		const { round1, median, p10, p90 } = timings.cases[lastCase[entry]];
		check(Object.keys(timings.cases).length === 1 && round1 > 0 && p10 > 0);
		result.nativeRoundTripUs = { first: round1, median, p10, p90 };
	}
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
	result.initial = initialAwaits(() => lines[row++]);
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
