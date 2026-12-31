// SilicTS D7 board parity. Project license not selected.
import { timer } from '@silicts/system';

// Keep these four receivers identical to the isolated ownership audit.
// Observe identity after the field reads. Otherwise the optimizer can
// replace the entire receiver with scalars and leave no loan to audit.
function mixed(x:i32, y:i32, name:string):i32 {
	let p={x,y,name};
	const alias=p;
	const a=p.x;
	const b=p.y;
	const sum=a-b+p.x-alias.x;
	return alias===p ? sum : 0;
}
function repeat(x:i32, y:i32):i32 {
	let p={x,y};
	const alias=p;
	const sum=p.x+p.y+alias.x+alias.y;
	return alias===p ? sum : 0;
}
function conditional(x:i32,y:i32):i32 {
	if (x<0) return y;
	let p={x,y};
	const sum=p.x+p.y+p.x+p.y;
	// Replace the owner after its last read. The early exit never borrows.
	p={x:y,y:x};
	return sum+p.x-y;
}

// An inlined two-field record argument snapshots its receiver, then
// evaluates a scalar argument before issuing both checked field reads.
interface Pair { x:i32; y:i32; }
function sumPair(p:Pair, extra:i32):i32 { return p.x+p.y+extra; }
function grouped(x:i32,y:i32):i32 {
	let p={x,y};
	const alias=p;
	// Exercise verified arithmetic during setup while preserving the control sum.
	const result=sumPair(p, -x + x + 4);
	// Reuse the dead receiver temporary before the identity check can move
	// p away. The two checked reads must complete while p is still live.
	const check=p.x;
	return alias===p ? result+check-x : 0;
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
	sum = 0;
	start = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) sum += grouped(i + round, i * 3 + round * 2 + 1);
	report('ownership-grouped', timer.getMicroseconds() - start, sum, 128 * (259 + 3 * round));
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

runRound();
