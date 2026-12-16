// SilicTS N1 explicit-width controls. Project license not selected.
// Standalone UVM38 entry. The C++ ports are in floors/numeric.cpp.
import { timer } from '@silicts/system';

const COUNT = 4096;
const bytes = new Uint8Array(1024);
let round = 0;

function lcg(seed: i32, count: i32): number {
	let x = u32(seed);
	for (let i: i32 = 0; i < count; i++) x = x * u32(1664525) + u32(1013904223);
	return Number(x);
}

function mix(seed: i32, count: i32): number {
	let x: i32 = seed;
	for (let i: i32 = 0; i < count; i++) {
		x += i;
		x ^= x >> i32(7);
		x -= i32(0x13579b);
	}
	return Number(x);
}

function divide(seed: i32, count: i32): number {
	let total: i32 = 0;
	for (let i: i32 = 0; i < count; i++) {
		const divisor = (i + seed) & i32(31);
		if (divisor !== i32(0)) total += (i - i32(90000)) / divisor;
	}
	return Number(total);
}

// Use deterministic microsecond timestamps beyond binary64's exact range.
// Only the final, small checksum crosses an ordinary number boundary.
function delta(seed: i32, count: i32): number {
	const origin = i64('9007199254740992');
	let previous = origin + i64(seed);
	let total: i64 = 0;
	for (let i: i32 = 1; i <= count; i++) {
		const now = origin + i64(i) * i64(1001) + i64((i * seed) & i32(31));
		total += (now - previous) ^ i64(3);
		previous = now;
	}
	return Number(total);
}

function axpy(seed: i32, count: i32): number {
	const a: f32 = 0.375;
	let x = f32(seed);
	let y: f32 = 0;
	for (let i: i32 = 0; i < count; i++) {
		y = a * x + y;
		x += f32(0.03125);
	}
	return Number(y);
}

function constants(seed: i32, count: i32): number {
	let x = f32(seed);
	let total: f32 = 0;
	for (let i: i32 = 0; i < count; i++) {
		total += x * f32(0.1) + f32(0.5);
		x += f32(0.125);
	}
	return Number(total);
}

function compare(seed: i32, count: i32): number {
	let a = seed * i32(1664525);
	let b = u32(seed) * u32(2654435769);
	let hits: i32 = 0;
	for (let i: i32 = 0; i < count; i++) {
		a += i32(1103515245);
		b += u32(2654435769);
		// Exact mixed comparison on UVM38, including negative signed values.
		if (a < i32(0) || u32(a) < b) hits++;
	}
	return Number(hits);
}

function narrow(seed: i32, count: i32): number {
	let x = u8(seed);
	for (let i: i32 = 0; i < count; i++) {
		x += u8(13);
		x ^= x >> u8(3);
	}
	return Number(x);
}

// Seeds are 0..127, so both inputs are 0..254. Only one function
// establishes the bound locally, independent of its caller.
function proven(seed: i32, count: i32): number {
	let total: i32 = 0;
	for (let i: i32 = 0; i < count; i++) {
		const x = seed + (i & i32(127));
		total += i32(u8(x & i32(255)));
	}
	return Number(total);
}

function checked(seed: i32, count: i32): number {
	let total: i32 = 0;
	for (let i: i32 = 0; i < count; i++) {
		const x = seed + (i & i32(127));
		total += i32(u8(x));
	}
	return Number(total);
}

// The current explicit conversion requires a finite integral operand.
// The future implicit conversion will need a separate fractional-input case.
function exactInt(seed: i32, count: i32): number {
	let x = f32(seed);
	let total: i32 = 0;
	for (let i: i32 = 0; i < count; i++) {
		total += i32(x);
		x += f32(1);
	}
	return Number(total);
}

function coord(seed: i32, count: i32): number {
	let total: f32 = 0;
	for (let i: i32 = 0; i < count; i++) total += f32(seed + i) - f32(12.5);
	return Number(total);
}

function bufferSum(_seed: i32, count: i32): number {
	let total: u32 = 0;
	for (let i: i32 = 0; i < count; i++) total += u32(bytes[i]);
	return Number(total);
}

function run(name: string, work: (seed: i32, count: i32) => number, seed: i32, count: i32): void {
	const start = timer.getMicroseconds();
	const result = work(seed, count);
	const elapsed = timer.getMicroseconds() - start;
	console.log('BENCH ' + round + ' ' + name + ' ' + elapsed / Number(count));
	console.log('CHECK ' + round + ' ' + name + ' ' + result);
}

function pass(suffix: string, seed: i32): void {
	const count = i32(COUNT);
	run('num-u32-lcg' + suffix, lcg, seed, count);
	run('num-i32-mix' + suffix, mix, seed, count);
	run('num-i32-div' + suffix, divide, seed, count);
	run('num-i64-delta' + suffix, delta, seed, count);
	run('num-f32-axpy' + suffix, axpy, seed, count);
	run('num-f32-const' + suffix, constants, seed, count);
	run('num-cmp-mixed' + suffix, compare, seed, count);
	run('num-narrow-u8' + suffix, narrow, seed, count);
	run('num-cast-proven' + suffix, proven, seed, count);
	run('num-cast-checked' + suffix, checked, seed, count);
	run('num-f32-to-int-exact' + suffix, exactInt, seed, count);
	run('num-f32-coord' + suffix, coord, seed, count);
	for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 13 + Number(seed)) & 255;
	bytes[0] = 0;
	run('num-buffer-sum' + suffix, bufferSum, seed, i32(bytes.length));
}

function next(): void {
	round++;
	pass('', i32(37));
	pass('-vary', i32((round * 37 + 17) & 127));
	if (round < 27) setTimeout(next, 1000);
}

next();
