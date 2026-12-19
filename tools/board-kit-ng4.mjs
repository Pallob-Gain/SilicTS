// SilicTS async watchdog and reset control. Project license not selected.
import { FrameReader } from './protocol.mjs';

export function ng4Job() {
	const entry = 'ng4-soak', name = 'control-only-' + entry;
	return { entry, name, id: name, ng4: true, standalone: true, capture: { timeoutSec: 660, ng4: true } };
}

function check(ok, reason) {
	if (!ok) throw new Error('Invalid NG4 ' + reason);
}

// Keep binary frames interleaved with console markers. A snapshot from
// the previous generation cannot confirm the remount or completion.
export function analyzeNg4(bytes) {
	const events = [];
	const reader = new FrameReader({
		onFrame(frame) {
			check(frame.type === 'snapshot' && !frame.faulted && !frame.disposed && !frame.failure &&
				frame.states.length === 1, 'snapshot');
			events.push(frame.states[0].value);
		},
		onText(line) {
			check(!/console\.error|uncaught|panic|task_wdt|Guru Meditation|Brownout|Backtrace:|\x00/i.test(line), 'fault');
			if (events.length) check(!/rst:0x|cpu_start: Pro cpu start|start in 4|USB console ready/i.test(line), 'restart');
			if (line.includes('NG4 ')) {
				check(line.startsWith('console.log: NG4 '), 'marker');
				events.push(line.slice('console.log: NG4 '.length));
			}
		},
	});
	reader.push(bytes);
	reader.end();
	let index = 0;
	// Opening USB late may lose the first startup log only.
	if (events[index] === 'mounted') index++;
	for (const event of ['pending', 1, 'mounted', 0, 'pending', 'active']) {
		check(events[index++] === event, 'reset sequence');
	}
	let elapsedUs = 0, batches = 0, progress = 0;
	for (;;) {
		const match = /^(progress|finished) ([1-9]\d*) ([1-9]\d*)$/.exec(events[index++]);
		check(match, 'progress marker');
		const count = Number(match[2]), elapsed = Number(match[3]);
		check(Number.isSafeInteger(count) && count > batches && count <= 660000 &&
			elapsed > elapsedUs && elapsed - elapsedUs <= 10000000, 'progress');
		batches = count;
		if (match[1] === 'finished') {
			check(elapsed >= 601000000 && elapsed <= 660000000 && events[index++] === 2 &&
				index === events.length, 'completion');
			return { elapsedUs: elapsed, batches, progress };
		}
		check(elapsed - elapsedUs >= 5000000 && elapsed < 601000000, 'interval');
		elapsedUs = elapsed;
		progress++;
	}
}
