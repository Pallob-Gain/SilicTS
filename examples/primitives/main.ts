// SilicTS global native numeric types. Project license not yet selected.
import { timer } from '@silicts/system';

// Numeric types and conversions are global: no numeric-type imports are needed.
let byte: u8 = 255;
let half: u16 = 65535;
let word: u32 = 4294967295;
let wide: u64 = u64('18446744073709551615');
byte = u8.wrap(byte + 1);
half = u16.wrap(half + 1);
word++;
wide++;
console.log('Unsigned wrap:', byte, half, word, wide);

let signedByte: i8 = 127;
let signedHalf: i16 = 32767;
let signedWord: i32 = 2147483647;
let signedWide: i64 = i64('9223372036854775807');
signedByte = i8.wrap(signedByte + 1);
signedHalf = i16.wrap(signedHalf + 1);
signedWord++;
signedWide++;
console.log('Signed wrap:', signedByte, signedHalf, signedWord, signedWide);

const exact: u64 = u64('9007199254740993');
console.log('Exact 64-bit addition:', exact + u64(2));

let single: f32 = 16777216;
let double: f64 = 16777216;
single += f32(1);
double += f64(1);
console.log('Single / double precision:', single, double);

const length: usize = usize(16);
const offset: isize = isize(-4);
console.log('Target-sized values:', length, offset);

function accumulate(iterations: u32, step: f32): f32 {
	let total: f32 = 0;
	for (let index: u32 = 0; index < iterations; index++) {
		total += step;
	}
	return total;
}

// A runtime input keeps this calculation observable when inspecting native code.
const step = f32(timer.getMicroseconds() % 2 + 1) / 16;
const started = timer.getMicroseconds();
const result = accumulate(u32(100000), step);
console.log('f32 accumulation:', result, 'elapsed us:', timer.getMicroseconds() - started);
console.log('Primitive numeric example complete');
