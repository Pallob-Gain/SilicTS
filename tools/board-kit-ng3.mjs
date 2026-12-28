// SilicTS NG3 test-mode control trials. Project license not selected.
import { decodeOutput } from './protocol.mjs';

// Expected instructions are checked against the interpreter on the exact
// ES3C28P sources in board-kit-ng3.test.mjs. Reset starts a fresh count.
// The ready log now appends typed arguments without two intermediate TEXT operations.
// The timer of the psram program captures each class that failWorker needs.
const instructions = { internal: 73762, psram: 73915 };
const modes = ['cancel', 'expire', 'race', 'timer'];
const cancellation = 'application execution cancelled';
const expiry = 'application watchdog timeout';

export function ng3Jobs() {
	const trials = [];
	let seed = 0;
	for (let i = 0; i < 16; i++) for (const traffic of [false, true]) {
		for (const mode of modes) {
			// Let the input handler enter spin before firing. Earlier delays
			// can interrupt event dispatch instead of the checkpointed loop.
			do { seed++; } while (randomWord(seed) % 20001 < 2000);
			trials.push({ mode, seed, traffic });
		}
	}
	return Object.keys(instructions).map(ng3 => {
		const entry = 'ng3-' + ng3, name = 'control-only-' + entry;
		return { name, id: name, entry, ng3, standalone: true, capture: { timeoutSec: 120, ng3, trials } };
	});
}

function check(ok, reason) {
	if (!ok) throw new Error('Invalid NG3 ' + reason);
}

// Mirror uvm_test_control.c. The delay and gap bind each row to the seed.
function randomWord(value) {
	value ^= value << 13;
	value ^= value >>> 17;
	return (value ^ (value << 5)) >>> 0;
}

const row = /^console\.info: test-control seed=(\d+) external=(true|false) delay_us=(\d+) gap_cycles=(\d+) copies=(\d+) timer_error=0 cancel_us=(\d+) expire_us=(\d+) observed_us=(\d+) observed_word=(\d+) final_word=(\d+) fault=(.*)$/;
const error = /^console\.error: RuntimeError: (application execution cancelled|application watchdog timeout) \(serial in spin, pc \d+\)$/;
const worker = /^console\.error: RuntimeError: primitive integer division by zero \(async in spin, pc \d+\)$/;

export function analyzeNg3(bytes, placement) {
	const job = ng3Jobs().find(j => j.ng3 === placement);
	check(job, 'placement');
	const external = placement === 'psram';
	const frames = decodeOutput(bytes), startup = frames[0];
	check(frames.length === 1 && startup.type === 'snapshot' && !startup.disposed && !startup.faulted &&
		startup.logs.length === 1 && startup.logs[0] === 'NG3 ready 16384' &&
		startup.metrics.instructions === instructions[placement], 'startup snapshot or instruction count');
	const lines = frames.text.filter(line => /console\.error|test-control|NG3 ready|uncaught|panic|task_wdt|Guru Meditation/i.test(line));
	let at = 0;
	const ready = () => check(lines[at++] === 'console.log: NG3 ready 16384', 'reset');
	// USB may connect before or after the initial startup log. The first
	// requested reset, like all following resets, must always be observed.
	if (lines[1] === 'console.log: NG3 ready 16384') ready();
	ready();
	const groups = new Map();
	for (const { mode, seed, traffic } of job.capture.trials) {
		const failure = error.exec(lines[at++]), match = row.exec(lines[at++]);
		check(failure && match, 'trial output at seed ' + seed);
		const [, actual, , delay, gap, copies, cancel, expire, observed, word, final] = match.map(Number);
		const first = randomWord(seed), second = randomWord(first);
		check(actual === seed && (match[2] === 'true') === external && delay === first % 20001 &&
			gap === (mode === 'race' ? randomWord(second) % 101 : 0) &&
			Number.isSafeInteger(copies) && (copies > 0) === traffic, 'placement, seed or PSRAM traffic');
		const expected = mode === 'cancel' ? 1 : mode === 'expire' ? 2 : 3;
		check([cancel, expire, observed].every(Number.isSafeInteger) &&
			(cancel > 0) === !!(expected & 1) && (expire > 0) === !!(expected & 2) &&
			final === expected && word > 0 && word <= 3 && (word & final) === word, 'control word');
		if (mode === 'race') check(second & 1 ? expire <= cancel : cancel <= expire, 'writer order');
		check((!(word & 1) || observed >= cancel) && (!(word & 2) || observed >= expire), 'observation time');
		// An in-flight cancellation may be seen before expiry. If both are
		// visible at the failing read, expiry must take precedence.
		check(match[11] === (word & 2 ? expiry : cancellation) && failure[1] === match[11], 'fault precedence');
		const key = mode + traffic;
		if (!groups.has(key)) groups.set(key, { mode, traffic, times: [], both: 0 });
		const group = groups.get(key);
		group.times.push(observed - Math.min(cancel || Infinity, expire || Infinity));
		if (word === 3) group.both++;
		ready();
	}
	if (external) check(worker.test(lines[at++]), 'worker failure');
	check(at === lines.length, 'unexpected output');
	const latency = Array.from(groups.values(), ({ mode, traffic, times, both }) => {
		times.sort((a, b) => a - b);
		const percentile = p => times[Math.ceil(p * times.length) - 1];
		return { mode, traffic, samples: times.length, both, p50: percentile(.5), p99: percentile(.99), max: times.at(-1) };
	});
	check(latency.some(group => group.both > 0), 'missing simultaneous expiry and cancellation');
	return { instructions: startup.metrics.instructions, workerFailure: external, latency };
}
