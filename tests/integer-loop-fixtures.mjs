// SilicTS NG1 integer loop nest fixtures. Project license not selected.
// Shared by tests/integer-loops-aot.test.mjs and tools/typed-fuzz.mjs, and
// free of test registrations so tools can import it. Every
// value fixture stays in the common JavaScript/TypeScript domain so Node is an
// independent oracle. Results are printed with show(), which keeps -0 visible.

/** Formats a Number exactly as String() does, but distinguishes -0 from +0. */
export const showHelper = `
function show(x: f64): string {
	return x === 0 ? (1 / x < 0 ? '-0' : '0') : String(x);
}
`;

// Bounds, steps and entry values arrive as parameters where the plan expects
// a guarded nest, and as literals where it expects a proven (static) nest.
export const valueFixture = `${showHelper}
const bytes = Buffer.alloc(64);
for (let index = 0; index < 64; index++) bytes[index] = index < 20 ? 32 : index;
const pcm = Buffer.alloc(512);
for (let index = 0; index < 256; index++) pcm.writeInt16LE(((index * 40503) & 0xffff) - 32768, index * 2);
pcm.writeInt16LE(-32768, 0);
pcm.writeInt16LE(32767, 2);
const scan = Buffer.alloc(160);
for (let index = 0; index < 160; index++) scan[index] = 32;

// Deliberately use f64 counters for NG1 specialization. Unannotated
// zero-initialized counters already compile to native i32 on UVM40.
// Inserting a counter with no reduction crosses a boxed boundary on every trip.
function fillMap(n: f64): f64 {
	const map = new Map<f64, f64>();
	for (let i: f64 = 0; i < n; i++) map.set(i, i + 1);
	return map.size;
}
function fillSet(n: f64): f64 {
	const set = new Set<f64>();
	for (let i: f64 = 0; i < n; i++) set.add(i);
	return set.size;
}
function fillAndSum(n: f64): f64 {
	const map = new Map<f64, f64>();
	let sum: f64 = 0;
	for (let i: f64 = 0; i < n; i++) {
		map.set(i, i + 1);
		sum += i;
	}
	return sum + map.size;
}

// Inclusive and exclusive boundaries.
function inclusiveZero(): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 0; i <= 0; i++) runs++;
	return show(runs) + ' ' + show(i);
}
function exclusiveZero(): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 0; i < 0; i++) runs++;
	let j: f64 = 0;
	for (j = 0; j <= -1; j++) runs++;
	return show(runs) + ' ' + show(i) + ' ' + show(j);
}
function inclusive(n: f64): string {
	let runs = 0;
	let sum: f64 = 0;
	let i: f64 = 0;
	for (i = 0; i <= n; i++) {
		runs++;
		sum += i;
	}
	return show(runs) + ' ' + show(sum) + ' ' + show(i);
}
function offsetInclusive(n: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 0; i + 1 <= n; i++) runs++;
	return show(runs) + ' ' + show(i);
}
function unevenStep(n: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 1; i <= n; i += 3) runs++;
	return show(runs) + ' ' + show(i);
}

// The final induction update after the last successful test.
function finalUpdateStatic(): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 2147483640; i <= 2147483647; i++) runs++;
	return show(runs) + ' ' + show(i);
}
function finalUpdate(start: f64, bound: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = start; i <= bound; i++) runs++;
	return show(runs) + ' ' + show(i);
}
function earlyBreakFromZero(): string {
	let i: f64 = 0;
	for (i = 0; i <= 2147483647; i++) {
		if (i === 1000) break;
	}
	return show(i);
}
function earlyBreakFromOne(): string {
	let i: f64 = 0;
	for (i = 1; i <= 2147483647; i++) {
		if (i === 1000) break;
	}
	return show(i);
}
function nearPowerOf31(bound: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 2147483000; i < bound; i++) runs++;
	return show(runs) + ' ' + show(i);
}
function descendingPastMinimum(): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = -2147483645; i >= -2147483648; i--) runs++;
	return show(runs) + ' ' + show(i);
}

// Strict inequality: exact unit steps and reachable integral bounds only.
function notEqual(n: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 0; i !== n; i++) {
		runs++;
		if (runs === 50) break;
	}
	return show(runs) + ' ' + show(i);
}
function notEqualDescending(n: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = n; i !== 0; i--) {
		runs++;
		if (runs === 50) break;
	}
	return show(runs) + ' ' + show(i);
}
function notEqualUnreachable(): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 10; i !== 5; i++) {
		runs++;
		if (runs === 50) break;
	}
	return show(runs) + ' ' + show(i);
}
function notEqualStepTwo(start: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = start; i !== 7; i += 2) {
		runs++;
		if (runs === 50) break;
	}
	return show(runs) + ' ' + show(i);
}
function notEqualNearPowerOf53(): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 9007199254740990; i !== 9007199254740994; i++) {
		runs++;
		if (runs === 10) break;
	}
	return show(runs) + ' ' + show(i);
}

// Fractional, NaN and infinite bounds.
function fractional(n: f64): string {
	let below = 0;
	let i: f64 = 0;
	for (i = 0; i < n; i++) below++;
	let through = 0;
	let j: f64 = 0;
	for (j = 0; j <= n; j++) through++;
	return show(below) + ' ' + show(i) + ' ' + show(through) + ' ' + show(j);
}
function fractionalDescending(n: f64): string {
	let above = 0;
	let i: f64 = 0;
	for (i = 3; i > n; i--) above++;
	let through = 0;
	let j: f64 = 0;
	for (j = 3; j >= n; j--) through++;
	return show(above) + ' ' + show(i) + ' ' + show(through) + ' ' + show(j);
}
function literalFractional(): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 0; i < 2.5; i++) runs++;
	let j: f64 = 0;
	for (j = 10; j >= 7.5; j--) runs++;
	return show(runs) + ' ' + show(i) + ' ' + show(j);
}
function nonFinite(n: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 0; i < n; i++) {
		runs++;
		if (runs === 20) break;
	}
	let down = 0;
	let j: f64 = 0;
	for (j = 0; j > n; j--) {
		down++;
		if (down === 20) break;
	}
	return show(runs) + ' ' + show(i) + ' ' + show(down) + ' ' + show(j);
}

// Accumulators: -0.0 entries and partial sums beyond 2^53.
function accumulate(start: f64, n: f64): string {
	let sum: f64 = start;
	for (let i: f64 = 0; i < n; i++) sum += i;
	return show(sum);
}
function negativeZeroLiteral(n: f64): string {
	let sum: f64 = -0.0;
	for (let i: f64 = 0; i < n; i++) sum -= i;
	return show(sum);
}
function bigAccumulator(start: f64, n: f64, step: f64): string {
	let sum: f64 = start;
	for (let i: f64 = 0; i < n; i++) sum += step;
	return show(sum);
}
function bigAccumulatorStatic(): string {
	let sum: f64 = 9007199254740000;
	for (let i: f64 = 0; i < 10; i++) sum += 999;
	return show(sum);
}
function scaledSum(n: f64): string {
	let sum: f64 = 0;
	for (let i: f64 = 0; i < n; i++) sum += i * 4503599627370496;
	return show(sum);
}

// Every arithmetic intermediate, not only the stored values.
function intermediates(n: f64): string {
	let last: f64 = 0;
	for (let i: f64 = 0; i < n; i++) last = (i + 9007199254740990) - 9007199254740990;
	return show(last);
}
function wideProducts(n: f64): string {
	let last: f64 = 0;
	for (let i: f64 = 0; i < n; i++) last = i * 3000000000;
	return show(last);
}

// Descending counters and invariant register steps, read after the loop.
// Compare a module binding read through its closure cell at each
// iteration with a local or parameter buffer. Both can use integer
// counters while checking the actual receiver at the original read.
function countDown(n: f64): string {
	let sum: f64 = 0;
	let at = n - 1;
	while (at >= 0) {
		sum += bytes[at];
		at -= 4;
	}
	return show(sum) + ' ' + show(at);
}
function countDownLocal(n: f64): string {
	const data = bytes;
	let sum: f64 = 0;
	let at = n - 1;
	while (at >= 0) {
		sum += data[at];
		at -= 4;
	}
	return show(sum) + ' ' + show(at);
}
function descendingByThree(n: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = n; i > 0; i -= 3) runs++;
	return show(runs) + ' ' + show(i);
}
function stepped(n: f64, step: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = 0; i < n; i += step) {
		runs++;
		if (runs === 40) break;
	}
	return show(runs) + ' ' + show(i);
}
function steppedDown(n: f64, step: f64): string {
	let runs = 0;
	let i: f64 = 0;
	for (i = n; i >= 0; i -= step) {
		runs++;
		if (runs === 40) break;
	}
	return show(runs) + ' ' + show(i);
}

// Nests: the benchmark's passes loop, and trip products beyond 2^31 - 1.
function passes(count: f64): string {
	const data = bytes;
	const total = count / 16;
	let sum: f64 = 0;
	let pass: f64 = 0;
	for (pass = 0; pass < total; pass++) {
		for (let i: f64 = 0; i < 16; i++) sum += data[i + 20];
	}
	return show(sum) + ' ' + show(pass);
}
function overflowingNest(rows: f64, cols: f64): string {
	let sum: f64 = 0;
	let r: f64 = 0;
	for (r = 0; r < rows; r++) {
		for (let c: f64 = 0; c < cols; c++) sum += r * c;
		if (r === 2) break;
	}
	return show(sum) + ' ' + show(r);
}

// Monotone conditional counters and byte scans.
function skipSpaces(n: f64): string {
	let i: f64 = 0;
	while (i < n && bytes[i] === 0x20) i++;
	return show(i);
}
function skipSpacesLocal(data: Buffer, n: f64): string {
	let i: f64 = 0;
	while (i < n && data[i] === 0x20) i++;
	return show(i);
}
function countSpaces(n: f64): string {
	let count = 0;
	for (let i: f64 = 0; i < n; i++) {
		if (bytes[i] === 32) count++;
	}
	return show(count);
}
function countSpacesLocal(data: Buffer, n: f64): string {
	let count = 0;
	for (let i: f64 = 0; i < n; i++) {
		if (data[i] === 32) count++;
	}
	return show(count);
}
function monotone(n: f64): string {
	let i: f64 = 0;
	let runs = 0;
	while (i < n) {
		if (bytes[i] & 1) i += 2;
		else i += 1;
		runs++;
	}
	return show(i) + ' ' + show(runs);
}
function scanRuns(count: f64): string {
	const data = scan;
	const n = data.length;
	let scanned: f64 = 0;
	let pass = 0;
	while (scanned < count) {
		const run = Math.min(32 + ((pass * 37) & 63), count - scanned);
		const start = (pass * 13) & 63;
		data[start + run] = 46;
		let i: f64 = start;
		while (i < n && data[i] === 32) i++;
		data[start + run] = 32;
		scanned += i - start;
		pass++;
	}
	return show(scanned) + ' ' + show(pass);
}
function steppedSum(samples: f64, start: f64, step: f64): string {
	let sum: f64 = 0;
	for (let i: f64 = 0; i < samples; i += step) sum += pcm.readInt16LE(start + i * 2);
	return show(sum);
}
// The loudness estimate of examples/voice-assistant/src/sound.ts.
function level(data: Buffer, start: f64, size: f64): f64 {
	const samples: int = Math.floor(size / 2);
	if (samples < 1) return 0;
	const step = samples > 16 ? (samples / 16) | 1 : 1;
	let sum: f64 = 0;
	let count = 0;
	for (let index = 0; index < samples; index += step) {
		sum += data.readInt16LE(start + index * 2);
		count++;
	}
	const mean = sum / count;
	let deviation: f64 = 0;
	for (let index = 0; index < samples; index += step) {
		const value = data.readInt16LE(start + index * 2) - mean;
		deviation += value < 0 ? -value : value;
	}
	return deviation / count;
}

// Exits from inside the nest. Preserve the original binary64 comparison
// for both forms of the checked byte load. The mixed u8/f64 comparison
// is covered separately by swappedWindow below.
function findByte(value: f64, n: f64): string {
	for (let i: f64 = 0; i < n; i++) {
		const code: f64 = bytes[i];
		if (code === value) return 'found ' + show(i);
	}
	return 'missing';
}
function findByteLocal(data: Buffer, value: f64, n: f64): string {
	for (let i: f64 = 0; i < n; i++) {
		const code: f64 = data[i];
		if (code === value) return 'found ' + show(i);
	}
	return 'missing';
}
// The receiver is written in the nest: the first iteration reads first, not
// the invariant second that the MOVE copies (EFF-5). Never hoist a window.
function swappedWindow(first: Buffer, second: Buffer, value: f64, n: f64): string {
	let data = first;
	for (let i: f64 = 0; i < n; i++) {
		if (data[i] === value) return 'found ' + show(i);
		data = second;
	}
	return 'missing';
}
function labelled(n: f64): string {
	let hits = 0;
	let r: f64 = 0;
	outer: for (r = 0; r < n; r++) {
		for (let c: f64 = 0; c < n; c++) {
			if (c > r) continue outer;
			if (r * c === 12) break outer;
			hits++;
		}
	}
	return show(hits) + ' ' + show(r);
}
function throwAt(n: f64): f64 {
	let sum: f64 = 0;
	for (let i: f64 = 0; i < 10; i++) {
		if (i === n) throw new Error('at ' + show(i) + ' ' + show(sum));
		sum += i;
	}
	return sum;
}
// A proven nest (literal start, bound and step, no guard) that throws. Its
// counter is negative, so the unsigned-slot proofs of integer.rs do not
// already keep it native.
function throwAtStatic(): f64 {
	let sum: f64 = 0;
	for (let i: f64 = 0; i > -10; i--) {
		if (i === -6) throw new Error('at ' + show(i) + ' ' + show(sum));
		sum += i;
	}
	return sum;
}

// Products and negations that can produce -0.
function negativeProduct(n: f64, k: f64): string {
	let last: f64 = 1;
	for (let i: f64 = 0; i < n; i++) last = i * k;
	return show(last);
}
function negated(n: f64): string {
	let last: f64 = 1;
	for (let i: f64 = 0; i < n; i++) last = -i;
	return show(last);
}

// Every write of a counter inside its own loop: exit-path, temporary and
// inner-break writes, and updates that run before the test that fails.
function bigOnBreak(n: f64): string {
	let i: f64 = 0;
	for (i = 0; i < n; i++) {
		if (i === 3) { i = 5000000000; break; }
	}
	return show(i);
}
function bigOnBreakStatic(): string {
	let i: f64 = 0;
	for (i = 0; i < 10; i++) {
		if (i === 3) { i = 5000000000; break; }
	}
	return show(i);
}
function sumOnBreak(n: f64): string {
	let sum: f64 = 0;
	let i: f64 = 0;
	for (i = 0; i < n; i++) {
		sum += 1000000000;
		if (i === 4) { i = sum; break; }
	}
	return show(i) + ' ' + show(sum);
}
function leafOnBreak(n: f64, m: f64): string {
	let i: f64 = 0;
	let t: f64 = 0;
	for (i = 0; i < n; i++) {
		t = i + m;
		if (i === 2) { i = m; break; }
	}
	return show(i) + ' ' + show(t);
}
function feedOnBreak(n: f64): string {
	let sum: f64 = 0;
	let i: f64 = 0;
	for (i = 0; i < n; i++) {
		if (i === 3) { i = 3000000000; sum += i; break; }
		sum += i;
	}
	return show(i) + ' ' + show(sum);
}
function returnWritten(n: f64): f64 {
	for (let i: f64 = 0; i < n; i++) {
		if (i === 3) { i = 4294967296; return i; }
	}
	return -1;
}
function midWrite(n: f64): string {
	let last: f64 = 0;
	let i: f64 = 0;
	for (i = 0; i < n; i++) {
		const t = i;
		i = 5000000000;
		last = i;
		i = t;
	}
	return show(last) + ' ' + show(i);
}
function innerBreak(n: f64): string {
	let total: f64 = 0;
	for (let r: f64 = 0; r < n; r++) {
		let c: f64 = 0;
		for (c = 0; c < 8; c++) {
			if (c === r) { c = 3000000000; break; }
		}
		total += c;
	}
	return show(total);
}
function preDecrementStatic(): string {
	let i: f64 = -2147483640;
	let runs = 0;
	while (--i > -2147483649) runs++;
	return show(i) + ' ' + show(runs);
}
function preDecStaticSmall(): string {
	let i: f64 = -2147483645;
	let runs = 0;
	while (--i >= -2147483648) runs++;
	return show(i) + ' ' + show(runs);
}
function stepFirstStatic(): string {
	let i: f64 = -2147479000;
	let runs = 0;
	while ((i -= 1000) >= -2147483648) runs++;
	let j: f64 = 2147479000;
	while ((j += 1000) <= 2147483647) runs++;
	return show(i) + ' ' + show(j) + ' ' + show(runs);
}
function stepFirstNegative(): string {
	let i: f64 = -1000;
	let runs = 0;
	while ((i += 1000) <= 1000000) runs++;
	return show(i) + ' ' + show(runs);
}
function notEqualPre(): string {
	let i: f64 = -2147483640;
	let runs = 0;
	while (--i !== -2147483649) runs++;
	return show(i) + ' ' + show(runs);
}
function preIncrement(start: f64, n: f64): string {
	let i: f64 = start;
	let runs = 0;
	while (++i < n) {
		runs++;
		if (runs > 20) break;
	}
	return show(i) + ' ' + show(runs);
}
function preIncLe(start: f64): string {
	let i: f64 = start;
	let runs = 0;
	while (++i <= 2147483647) runs++;
	return show(i) + ' ' + show(runs);
}
function preDecrement(start: f64, n: f64): string {
	let i: f64 = start;
	let runs = 0;
	while (--i >= n) {
		runs++;
		if (runs > 20) break;
	}
	return show(i) + ' ' + show(runs);
}
function stepFirst(start: f64, n: f64): string {
	let i: f64 = start;
	let runs = 0;
	for (;;) {
		i += 1000;
		if (i > n) break;
		runs++;
	}
	return show(i) + ' ' + show(runs);
}
// The outer counter advances before an inner loop that reads it.
function advancedOuterStatic(): string {
	let last: f64 = 0;
	for (let i: f64 = 0; i < 2; ) {
		i++;
		for (let j: f64 = 0; j < 2; j++) last = i * 1073741824;
	}
	return show(last);
}
function advancedOuter(n: f64): string {
	let last: f64 = 0;
	for (let i: f64 = 0; i < n; ) {
		i++;
		for (let j: f64 = 0; j < 2; j++) last = i * 1073741824;
	}
	return show(last);
}

function runBoundaries(): void {
	for (const n of [0, 1, 8, 63.5]) console.log('fill', fillMap(n), fillSet(n), fillAndSum(n));
	console.log('inclusiveZero', inclusiveZero());
	console.log('exclusiveZero', exclusiveZero());
	for (const n of [0, 5, -1, 2.5, -0.5, -0.0, NaN, -Infinity]) console.log('inclusive', show(n), inclusive(n));
	console.log('inclusive tiny', inclusive(1e-300));
	for (const n of [0, 1, 4, 4.5]) console.log('offsetInclusive', show(n), offsetInclusive(n));
	for (const n of [0, 1, 7, 8, 9]) console.log('unevenStep', show(n), unevenStep(n));
}
function runFinalUpdates(): void {
	console.log('finalUpdateStatic', finalUpdateStatic());
	console.log('finalUpdate', finalUpdate(2147483640, 2147483647), finalUpdate(2147483646.5, 2147483647), finalUpdate(-5, -2147483649));
	console.log('earlyBreak', earlyBreakFromZero(), earlyBreakFromOne());
	const inputsN: f64[] = [2147483648, 2147483647.5, 2147483647, 2147482000];
	for (const n of inputsN) console.log('nearPowerOf31', show(n), nearPowerOf31(n));
	console.log('descendingPastMinimum', descendingPastMinimum());
}
function runStrictInequality(): void {
	for (const n of [10, 0, -3, 2.5, NaN]) console.log('notEqual', show(n), notEqual(n));
	for (const n of [5, 0, -2]) console.log('notEqualDescending', show(n), notEqualDescending(n));
	console.log('notEqualUnreachable', notEqualUnreachable());
	for (const start of [0, 1]) console.log('notEqualStepTwo', show(start), notEqualStepTwo(start));
	console.log('notEqualNearPowerOf53', notEqualNearPowerOf53());
}
function runFractional(): void {
	for (const n of [2.5, -0.5, 0.5, 3, -0.0]) console.log('fractional', show(n), fractional(n));
	console.log('fractional subnormal', fractional(5e-324), fractional(-5e-324));
	for (const n of [-1.5, 0.5, -0.5, 3, 2.75]) console.log('fractionalDescending', show(n), fractionalDescending(n));
	console.log('literalFractional', literalFractional());
	for (const n of [NaN, Infinity, -Infinity]) console.log('nonFinite', show(n), nonFinite(n));
}
function runAccumulators(): void {
	const inputsStartN: f64[][] = [[-0.0, 0], [-0.0, 1], [-0.0, 3], [0.5, 3], [-5, 3], [-0.0, -1]];
	for (const [start, n] of inputsStartN) console.log('accumulate', show(start), show(n), accumulate(start, n));
	for (const n of [0, 1, 2, 5]) console.log('negativeZeroLiteral', show(n), negativeZeroLiteral(n));
	const inputsStartNStep: f64[][] = [[9007199254740000, 10, 1000], [9007199254740891, 10, 10], [9007199254740891, 11, 10], [-9007199254740891, 11, -10], [9007199254740991, 3, 1], [0, 5, -0.0]];
	for (const [start, n, step] of inputsStartNStep) {
		console.log('bigAccumulator', show(start), show(n), show(step), bigAccumulator(start, n, step));
	}
	console.log('bigAccumulatorStatic', bigAccumulatorStatic());
	for (const n of [0, 1, 2, 3, 5]) console.log('scaledSum', show(n), scaledSum(n));
	for (const n of [1, 2, 3, 4, 7]) console.log('intermediates', show(n), intermediates(n));
	for (const n of [1, 2, 5]) console.log('wideProducts', show(n), wideProducts(n));
}
function runSteps(): void {
	for (const n of [64, 10, 1, 0]) console.log('countDown', show(n), countDown(n), countDownLocal(n));
	for (const n of [10, 9, 0, 2.5, -1]) console.log('descendingByThree', show(n), descendingByThree(n));
	const inputsNStep: f64[][] = [[10, 3], [10, 0.5], [10, 0], [10, -1], [-5, 2], [10, 2147483647], [10, NaN]];
	for (const [n, step] of inputsNStep) console.log('stepped', show(n), show(step), stepped(n, step));
	const inputsNStep2: f64[][] = [[10, 3], [10, 2.5], [0, 1], [10, -2]];
	for (const [n, step] of inputsNStep2) console.log('steppedDown', show(n), show(step), steppedDown(n, step));
	for (const n of [100, 128, 0, 17, 16.5]) console.log('passes', show(n), passes(n));
	const inputsRowsCols: f64[][] = [[5, 7], [70000, 70000], [3, 0]];
	for (const [rows, cols] of inputsRowsCols) console.log('overflowingNest', show(rows), show(cols), overflowingNest(rows, cols));
}
function runScans(): void {
	for (const n of [64, 5, 2.5, 0, NaN, -1, 20]) console.log('skipSpaces', show(n), skipSpaces(n), skipSpacesLocal(bytes, n));
	for (const n of [64, 21, 0.5]) console.log('countSpaces', show(n), countSpaces(n), countSpacesLocal(bytes, n));
	for (const n of [64, 33, 0]) console.log('monotone', show(n), monotone(n));
	for (const count of [1, 95, 1000]) console.log('scanRuns', show(count), scanRuns(count));
	const inputsSamplesStartStep: f64[][] = [[256, 0, 1], [200, 6, 3], [17, 2, 5], [0, 0, 1], [9.5, 0, 2]];
	for (const [samples, start, step] of inputsSamplesStartStep) console.log('steppedSum', show(samples), show(start), show(step), steppedSum(samples, start, step));
	const levels: [int, int][] = [[0, 512], [2, 300], [0, 1], [10, 33], [0, 64]];
	for (const [start, size] of levels) {
		pcm.writeInt16LE(((start * 7919 + size) & 0x7fff) - 16384, start);
		console.log('level', show(start), show(size), show(level(pcm, start, size)));
	}
}
function runCounterWrites(): void {
	console.log('bigOnBreak', bigOnBreak(10), bigOnBreak(2), bigOnBreak(3.5), bigOnBreakStatic());
	console.log('sumOnBreak', sumOnBreak(10), sumOnBreak(3));
	console.log('leafOnBreak', leafOnBreak(10, 5000000000), leafOnBreak(10, 7), leafOnBreak(10, -2147483649));
	console.log('feedOnBreak', feedOnBreak(10), feedOnBreak(2));
	console.log('returnWritten', show(returnWritten(10)), show(returnWritten(3)));
	console.log('midWrite', midWrite(3), midWrite(0));
	console.log('innerBreak', innerBreak(3), innerBreak(10), innerBreak(0));
	console.log('preDecrementStatic', preDecrementStatic(), preDecStaticSmall());
	console.log('stepFirstStatic', stepFirstStatic(), stepFirstNegative());
	console.log('notEqualPre', notEqualPre());
	const inputsStartN2: f64[][] = [[2147483640, 2147483648], [0, 5], [2147483646, 2147483647], [-0.0, 1]];
	for (const [start, n] of inputsStartN2) console.log('preIncrement', show(start), show(n), preIncrement(start, n));
	for (const start of [2147483640, 2147483646, 2147483647]) console.log('preIncLe', show(start), preIncLe(start));
	const inputsStartN3: f64[][] = [[-2147483640, -2147483648], [-2147483640, -2147483649], [5, 0], [5, -0.0]];
	for (const [start, n] of inputsStartN3) console.log('preDecrement', show(start), show(n), preDecrement(start, n));
	const inputsStartN4: f64[][] = [[2147480000, 2147483647], [0, 5000], [-1000, 0]];
	for (const [start, n] of inputsStartN4) console.log('stepFirst', show(start), show(n), stepFirst(start, n));
	console.log('advancedOuter', advancedOuterStatic(), advancedOuter(2), advancedOuter(1), advancedOuter(2.5));
}
function runExits(): void {
	console.log('findByte', findByte(25, 64), findByte(99, 64), findByte(32, 0));
	const inputsValueN: f64[][] = [[25, 64], [99, 64], [32, 0], [25.5, 64], [-0.0, 64], [NaN, 64], [2147483648, 64]];
	for (const [value, n] of inputsValueN) console.log('findByteLocal', show(value), show(n), findByteLocal(bytes, value, n));
	const inputsValueN2: f64[][] = [[25, 64], [0, 3], [7, 2]];
	for (const [value, n] of inputsValueN2) console.log('swappedWindow', show(value), show(n), swappedWindow(Buffer.alloc(2), bytes, value, n));
	for (const n of [4, 6, 2]) console.log('labelled', show(n), labelled(n));
	for (const n of [4, 20]) {
		try {
			console.log('throwAt', show(n), show(throwAt(n)));
		} catch (error) {
			console.log('caught', error.message);
		} finally {
			console.log('finally', show(n));
		}
	}
	try {
		console.log('throwAtStatic', show(throwAtStatic()));
	} catch (error) {
		console.log('caught', error.message);
	} finally {
		console.log('finally static');
	}
	const inputsNK: f64[][] = [[1, -1], [1, 2], [3, -2], [1, -0.0], [0, -1], [2, 0]];
	for (const [n, k] of inputsNK) console.log('negativeProduct', show(n), show(k), negativeProduct(n, k));
	for (const n of [0, 1, 3]) console.log('negated', show(n), negated(n));
}
runBoundaries();
runFinalUpdates();
runStrictInequality();
runFractional();
runAccumulators();
runSteps();
runScans();
runExits();
runCounterWrites();
`;

// Each button runs one nest that traps or is cancelled. A panic disposes the
// mount without running application catch or finally, and reset restores it.
export const trapCases = [
	['sumThrough', 'panic: index 8 outside sequence of length 8', ['sum 84', 'finally 7']],
	['steppedPast', 'numeric buffer offset is out of bounds', ['stepped 0']],
	['grid', 'panic: index 12 outside sequence of length 12', []],
	['spin', 'application watchdog timeout', ['spinning']],
	['spinStatic', 'application watchdog timeout', ['spinning']],
];

export const trapFixture = `
import { Button, View, render } from '@silicts/ui';
import { createDisplay } from '@silicts/display';
import { watchdog } from '@silicts/system';

const data = Buffer.alloc(8);
for (let index = 0; index < 8; index++) data[index] = index * 3;
const samples = Buffer.alloc(16);
const cells = Buffer.alloc(12);

// Each nest indexes a local Buffer. A proven integer counter must
// preserve the original access, trap PC and checked instruction charge.
function sumThrough(n: f64): f64 {
	const buffer = data;
	let sum: f64 = 0;
	for (let i: f64 = 0; i <= n; i++) sum += buffer[i];
	return sum;
}
function steppedPast(n: f64, step: f64): f64 {
	const buffer = samples;
	let sum: f64 = 0;
	for (let i: f64 = 0; i < n; i += step) sum += buffer.readInt16LE(i * 2);
	return sum;
}
function grid(): f64 {
	const buffer = cells;
	let sum: f64 = 0;
	for (let r: f64 = 0; r < 4; r++) {
		for (let c: f64 = 0; c < 4; c++) sum += buffer[r * 3 + c];
	}
	return sum;
}
function spin(n: f64): f64 {
	let count: f64 = 0;
	for (let i: f64 = 0; i < n; i++) count += 1;
	return count;
}
// A proven nest: literal bounds, a negative counter and no guard.
function spinStatic(): f64 {
	let count: f64 = 0;
	for (let i: f64 = 0; i > -2000000000; i--) count -= 1;
	return count;
}

function App() {
	return <View>
		<Button onClick={() => {
			for (const n of [7, 8]) {
				try { console.log('sum', sumThrough(n)); }
				finally { console.log('finally', n); }
			}
		}}>Through</Button>
		<Button onClick={() => {
			try {
				console.log('stepped', steppedPast(8, 3));
				console.log('stepped', steppedPast(9, 4));
			}
			catch (error) { console.log('caught'); }
			finally { console.log('finally'); }
		}}>Stepped</Button>
		<Button onClick={() => {
			try { console.log('grid', grid()); }
			finally { console.log('finally'); }
		}}>Grid</Button>
		<Button onClick={() => {
			console.log('spinning');
			watchdog.start({ timeoutMs: 30 });
			try { console.log('spun', spin(2147483647)); }
			finally { console.log('finally'); }
		}}>Spin</Button>
		<Button onClick={() => {
			console.log('spinning');
			watchdog.start({ timeoutMs: 30 });
			try { console.log('spun', spinStatic()); }
			finally { console.log('finally'); }
		}}>Spin static</Button>
	</View>;
}

console.log('ready');
render(App, { display: createDisplay() });
`;

// Integer loop shapes (NG1) for tools/typed-fuzz.mjs, with boundary arguments:
// signed zeros, NaN and infinite bounds, fractional bounds and steps, values
// next to 2^31 and 2^53, zero and negative steps. Every loop also stops after
// at most 12 passes, so bounds that are never reached stay finite and a run
// stays within compareTyped's budget of 100,000 instructions. Values stay
// below 1e21 and away from tiny fractions, where String() differs from Node.
const BOUNDARY = {
	start: ['0', '-0.0', '1', '-1', '0.5', '-0.5', '7', '2147483640', '2147483646', '2147483647', '-2147483648', '-2147483647',
		'9007199254740980', '-9007199254740980', '4294967290'],
	bound: ['0', '-0.0', '1', '-1', '0.5', '2.5', '-1.5', '10', '17', 'NaN', 'Infinity', '-Infinity', '2147483647',
		'2147483648', '2147483647.5', '-2147483648', '-2147483649', '9007199254740992', '9007199254740995', '4294967296'],
	step: ['1', '2', '3', '7', '0.5', '0', '-1', '-0.0', 'NaN', '2147483647', '1.5'],
	initial: ['0', '-0.0', '0.5', '-3', '9007199254740900'],
};
const ASCENDING = [['<', '++'], ['<=', '++'], ['<', '+= step'], ['<=', '+= step'], ['!==', '++'], ['!==', '+= 2'], ['<', '+= 3']];
const DESCENDING = [['>', '--'], ['>=', '--'], ['>', '-= step'], ['>=', '-= step'], ['!==', '--'], ['>=', '-= 3']];
const BODIES = [
	'sum += i;',
	'sum -= i;',
	'sum += i * K;',
	'sum = i * K;',
	'sum = -i;',
	// Any other index is an error.
	'if (i >= 0 && i < 64 && i % 1 === 0) sum += BYTES[i];',
	'if (i >= 0 && i < 32 && i % 1 === 0) sum += SAMPLES.readInt16LE(i * 2);',
	'if (i % 4 === 1) continue;\n\t\tsum += i;',
	'if (i === T) break;\n\t\tsum += i + 1;',
	'for (let j = 0; j < M; j++) sum += i + j;',
	// Writes of the counter inside its own loop: on exit paths, temporarily
	// on the latch path, and of an inner counter on its break path.
	'if (i === T) { i = W; break; }\n\t\tsum += i;',
	'sum += 1000000000;\n\t\tif (i === T) { i = sum; break; }',
	'if (i === T) { i = W; return show(sum) + \' \' + show(i) + \' returned\'; }\n\t\tsum += i;',
	'const t = i;\n\t\ti = W;\n\t\tsum += i;\n\t\ti = t;',
	'let c = 0;\n\t\tfor (c = 0; c < 3; c++) {\n\t\t\tif (c === M) { c = W; break; }\n\t\t}\n\t\tsum += c;',
	// Calculations and errors that leave the loop or an iteration.
	'if (i === T) return show(sum * 0.5 - i) + \' \' + show(-sum) + \' left\';\n\t\tsum += i;',
	'try { if (i === T) throw new Error(show(i)); sum += i; } catch (error) { sum += i * K; }',
	'try { if (runs > M) throw new Error(show(sum)); sum += i; } catch (error) { sum = sum - i; break; }',
];

/** A seeded program of integer loop shapes for tools/typed-fuzz.mjs. */
export function loopFixture(initial) {
	let state = initial;
	const pick = n => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
	const choose = list => list[pick(list.length)];
	const functions = [];
	for (let id = 0; id < 8; id++) {
		const [relation, update] = choose(pick(3) ? ASCENDING : DESCENDING);
		// Exercise local and captured buffer receivers independently.
		const local = pick(4) !== 0;
		// Whole-word placeholders: BYTES and SAMPLES contain T and M.
		const body = choose(BODIES).replace(/\bK\b/, choose(['2', '-1', '-0.0', '3', '0.5'])).replace(/\bT\b/, choose(['3', '-2', '7', '2147483647']))
			.replace(/\bM\b/, String(1 + pick(3))).replace(/\bW\b/, choose(['5000000000', '-3000000000', '2147483648', '-2147483649', '4294967296', '7']))
			.replace('BYTES', local ? 'data' : 'bytes').replace('SAMPLES', local ? 'pcm' : 'samples');
		// The update runs before the test (and so also before the test that
		// fails) in a third of the loops.
		const first = pick(3) === 0;
		const cap = 1 + pick(12);
		const calls = Array.from({ length: 5 }, () => {
			const args = [choose(BOUNDARY.start), choose(BOUNDARY.bound), choose(BOUNDARY.step)];
			return `\tconsole.log('loop${id}', ${args.map(value => `show(${value})`).join(', ')}, loop${id}(${args.join(', ')}));`;
		});
		functions.push(`
function loop${id}(start: f64, bound: f64, step: f64): string {
	const data = bytes;
	const pcm = samples;
	let runs = 0;
	let sum: f64 = ${choose(BOUNDARY.initial)};
	let i: f64 = start;
	${first ? `for (;;) {
		i ${update};
		if (!(i ${relation} bound)) break;` : `for (; i ${relation} bound; i ${update}) {`}
		runs++;
		if (runs > ${cap}) break;
		${body}
	}
	return show(sum) + ' ' + show(i) + ' ' + show(runs);
}
function run${id}(): void {
${calls.join('\n')}
}
run${id}();`);
	}
	// A monotone conditional scan over a message whose run of spaces ends in
	// a marker, so the scan never reads past the buffer.
	const spaces = pick(60);
	const scans = Array.from({ length: 6 }, () => {
		const begin = pick(spaces + 2), limit = choose(['0', '1', '-1', '2.5', 'NaN', 'Infinity', '63', '64', '2147483648', String(spaces)]);
		return `\tconsole.log('scan', ${begin}, show(${limit}), scan(${begin}, ${limit}));`;
	});
	return `${showHelper}
const bytes = Buffer.alloc(64);
for (let index = 0; index < 64; index++) bytes[index] = index < ${spaces} ? 32 : 48 + (index & 7);
const samples = Buffer.alloc(64);
for (let index = 0; index < 32; index++) samples.writeInt16LE(((index * ${1 + pick(40503)}) & 0xffff) - 32768, index * 2);
${functions.join('\n')}
function scan(begin: f64, n: f64): string {
	const data = bytes;
	let i = begin;
	while (i < n && data[i] === 32) i++;
	return show(i);
}
function runScans(): void {
${scans.join('\n')}
}
runScans();
`;
}
