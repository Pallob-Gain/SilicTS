// SilicTS native call and ordinary Array.map benchmark. No project license selected.
import { timer } from '@silicts/system';

// Separate helpers keep the direct-call case independent of callable creation.
function directStep(value: u32): u32 { return value * u32(3) + u32(1); }
function mapNumber(value: number): number { return value * 3 + 1; }
function mapWord(value: u32): u32 { return value * u32(3) + u32(1); }

function directBenchmark(sample: number): void {
	let checksum: u32 = 0;
	const started = timer.getMicroseconds();
	for (let index: u32 = 0; index < u32(200000); index++) checksum += directStep(index);
	const directUs = timer.getMicroseconds() - started;
	console.log('direct-u32', sample, directUs, checksum);
}

function inlineBenchmark(sample: number): void {
	let checksum: u32 = 0;
	const started = timer.getMicroseconds();
	for (let index: u32 = 0; index < u32(200000); index++) checksum += index * u32(3) + u32(1);
	const inlineUs = timer.getMicroseconds() - started;
	console.log('inline-u32', sample, inlineUs, checksum);
}

function numberMapBenchmark(sample: number, numbers: number[]): void {
	let numberCheck = 0;
	const started = timer.getMicroseconds();
	for (let repeat = 0; repeat < 2; repeat++) {
		const result = numbers.map(mapNumber);
		numberCheck += result[255];
	}
	const numberMapUs = timer.getMicroseconds() - started;
	console.log('map-number', sample, numberMapUs, numberCheck);
}

function numberLoopBenchmark(sample: number, numbers: number[]): void {
	let manualCheck = 0;
	const started = timer.getMicroseconds();
	for (let repeat = 0; repeat < 2; repeat++) {
		const result: number[] = [];
		result.length = numbers.length;
		for (let index = 0; index < numbers.length; index++) result[index] = numbers[index] * 3 + 1;
		manualCheck += result[255];
	}
	const numberLoopUs = timer.getMicroseconds() - started;
	console.log('loop-number', sample, numberLoopUs, manualCheck);
}

function wordMapBenchmark(sample: number, words: u32[]): void {
	let wordCheck: u32 = 0;
	const started = timer.getMicroseconds();
	for (let repeat = 0; repeat < 2; repeat++) {
		const result = words.map(mapWord);
		wordCheck += result[255];
	}
	const wordMapUs = timer.getMicroseconds() - started;
	console.log('map-u32', sample, wordMapUs, wordCheck);
}

const numbers: number[] = [];
const words: u32[] = [];
for (let index = 0; index < 256; index++) {
	numbers.push(index);
	words.push(u32(index));
}
for (let sample = 0; sample < 4; sample++) {
	directBenchmark(sample);
	await new Promise<void>(resolve => setTimeout(resolve, 20));
	inlineBenchmark(sample);
	await new Promise<void>(resolve => setTimeout(resolve, 20));
	numberMapBenchmark(sample, numbers);
	await new Promise<void>(resolve => setTimeout(resolve, 20));
	numberLoopBenchmark(sample, numbers);
	await new Promise<void>(resolve => setTimeout(resolve, 20));
	wordMapBenchmark(sample, words);
	await new Promise<void>(resolve => setTimeout(resolve, 20));
}
console.log('done');
