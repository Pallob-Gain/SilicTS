// SilicTS SDK numeric range regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from './helpers/numeric-machine.mjs';

function warnings(text) {
	const r = check(text, { softwareDouble: true });
	return r.diagnostics.map(d => [d.code, d.file.text.slice(d.start, d.start + d.length)]);
}

test('optional numeric defaults and lazy initialization retain only proven local bounds', () => {
	assert.deepEqual(warnings(`
		declare function create(): () => void;
		let construct: undefined | (() => void);
		function open(options: { rate?: i32; channels?: u8 }) {
			const rate = options.rate ?? 16000, channels = options.channels ?? 1;
			if (rate !== 8000 && rate !== 16000) return;
			const start = construct ?? (construct = create());
			const checked: u32 = rate, mono: u8 = channels;
			const unsafe: u8 = options.channels ?? 300;
		}`), [[98101, 'options.channels ?? 300']]);
});

test('skipped assignments, executed assignments and unknown calls never extend a proof', () => {
	for (const op of ['??', '??=', '||=', '&&=']) {
		assert.deepEqual(warnings(`
			function update(x: i32, option: i32 | undefined) {
				if (x < 0 || x > 255) return;
				option ${op} (x = 1024);
				const n: u8 = x;
			}`), [[98101, 'x']]);
	}
	assert.deepEqual(warnings(`
		function update(record: { n: i32 }, option: string | undefined, run: () => string) {
			if (record.n < 0 || record.n > 255) return;
			const label = option ?? run();
			const n: u8 = record.n;
		}`), [[98101, 'record.n']]);
});

test('variadic extrema select before converting, retain every operand and require trusted Math', () => {
	assert.deepEqual(warnings(`
		function clamp(x: i32, y: i32, z: i32) {
			if (x < 0 || y < 0 || z < 0) return;
			const n: u8 = Math.min(x, y, z, 255);
			const m: u8 = Math.max(Math.min(x, 10), Math.min(y, 15), 0);
			const overflow: u8 = Math.min(x, y, 256);
		}
		function custom(Math: { min(...values: i32[]): i32 }, x: u8, y: u8) {
			const n: u8 = Math.min(x, y, 255);
		}
		function mixed(x: u64, y: i32, a: f32, b: f64) {
			const n: u8 = Math.min(x, 5, y);
			const d = Math.max(1, a, b);
		}`), [
		[98101, 'Math.min(x, y, 256)'], [98101, 'Math.min(x, y, 255)'],
		[98101, 'Math.min(x, 5, y)'], [98105, 'y'], [98115, 'Math.max(1, a, b)'],
	]);
});

test('signed remainders can be negative even when unsigned bit masks fit', () => {
	assert.deepEqual(warnings(`
		function header(word: i64, field: u64) {
			const opcode: u8 = (word >> 4) & 15;
			const byte: u8 = (field >> 40) & 255;
			const negative: u8 = word % 16;
		}`), [[98101, 'word % 16']]);
});
