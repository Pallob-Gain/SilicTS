// SilicTS async handoff attribution. Project license not selected.
// Keep this image isolated so the handoff counters refer only to step().
// With --profile, divide handoff-pick cycles by handoff-active cycles.
// This measures scan share on adjacent resumes, not end-to-end latency.
import { timer } from '@silicts/system';

let round = 0;
async function step(n: int): Promise<int> {
	await new Promise<void>(resolve => setTimeout(resolve, 1));
	return n + 1;
}

async function run(): Promise<void> {
	round++;
	let value = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 16; i++) value = await step(value);
	const elapsed = timer.getMicroseconds() - start;
	if (value !== 16) throw new Error('continuation handoff');
	console.log('BENCH ' + round + ' async-handoff-us ' + Math.round(f64(elapsed) * 1000 / 16) / f64(1000));
	setTimeout(run, 60);
}

await run();
