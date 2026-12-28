// SilicTS NG3 instruction accounting for one complete benchmark round. Project license not selected.
import { decodeOutput } from './protocol.mjs';

// The host test checks these exact boundaries against the interpreter.
// UVM40 reads rooted fields directly and forwards scalar arguments.
// Check startup and resumed frames independently, including the final report.
// A loop with an await has one jump in front of it.
export const accountingCounts = { main: [98768], extended: [245798, 237], async: [27, 6509] };

export function accountingJobs() {
	return Object.keys(accountingCounts).map(entry => {
		const name = 'counted-' + entry;
		return { entry, name, id: name, accounting: true, capture: {
			timeoutSec: 45, accounting: true, final: 'console.info: test-counts done',
		} };
	});
}

export function analyzeCounts(bytes, suite) {
	const frames = decodeOutput(bytes);
	const counts = frames.map(frame => frame.metrics?.instructions);
	if (!Object.hasOwn(accountingCounts, suite) ||
		frames.some(frame => frame.type !== 'snapshot' || frame.faulted || frame.disposed) ||
		!frames.text.includes('console.info: test-counts done') ||
		JSON.stringify(counts) !== JSON.stringify(accountingCounts[suite]))
		throw new Error('Instruction-count mismatch for ' + suite + ' (' + counts.join(', ') + ')');
	return counts;
}

const schedule = {
	main: 'setInterval(runRound, ROUND_INTERVAL_MS);',
	extended: 'setTimeout(runRound, 1500);',
	async: 'setTimeout(run, 60);',
};

// Keep the measured operations (including clock-read) and all result checks.
// Report only the case names. No timing value selects work or reaches the log.
export function accountingSource(suite, source) {
	const timer = schedule[suite];
	const adaptive = 'elapsed >= TARGET_MICROS || count >= MAX_OPERATIONS';
	const timing = / \+ ' ' \+ Math\.round\([^\n]+ \/ f64\(1000\)/g;
	if (!timer || source.split(timer).length !== 2 || source.match(timing)?.length !== 1 ||
		source.split(adaptive).length !== (suite === 'main' ? 3 : 1))
		throw new Error('Unexpected benchmark harness for ' + suite);
	return source.replace(timer, '').replace(timing, '').replaceAll(adaptive, 'count === first');
}
