// SilicTS D7 board parity. Project license not selected.
import { timer } from '@silicts/system';

// Keep these three receivers identical to the isolated ownership audit.
function mixed(x:i32, y:i32, name:string):i32 {
	let p={x,y,name};
	const a=p.x;
	const b=p.y;
	return a-b+p.x-p.x;
}
function repeat(x:i32, y:i32):i32 {
	let p={x,y};
	return p.x+p.y+p.x+p.y;
}
function conditional(x:i32,y:i32):i32 {
	if (x<0) return y;
	let p={x,y};
	return p.x+p.y+p.x+p.y;
}

let round: i32 = 0;

function report(name: string, elapsed: i64, sum: i32, expected: i32): void {
	if (sum !== expected || elapsed <= 0) throw new Error('Ownership benchmark failed');
	console.log('BENCH ' + round + ' ' + name + ' ' + f64(elapsed) / 128);
	console.log('CHECK ' + round + ' ' + name + ' ' + sum);
}

function runRound(): void {
	round++;
	// Vary both operands on each iteration and publish every sum. Alternate
	// the early return and record path in the conditional case.
	let sum: i32 = 0;
	let start = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) sum += mixed(i + round, i * 3 + round * 2 + 1, 'clock');
	report('ownership-mixed', timer.getMicroseconds() - start, sum, -128 * (128 + round));
	sum = 0;
	start = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) sum += repeat(i + round, i * 3 + round * 2 + 1);
	report('ownership-repeat', timer.getMicroseconds() - start, sum, 128 * (510 + 6 * round));
	sum = 0;
	start = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) {
		const x = i + round;
		sum += conditional((i & 1) === 0 ? x : -x, i * 3 + round * 2 + 1);
	}
	report('ownership-conditional', timer.getMicroseconds() - start, sum, 64 * (699 + 8 * round));
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

runRound();
