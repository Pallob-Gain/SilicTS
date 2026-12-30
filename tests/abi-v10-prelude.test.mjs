// SilicTS ABI v10 freestanding prelude, link checks and Node reference vectors. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findClang } from '../tools/aot.mjs';

const root = resolve(import.meta.dirname, '..');
const source = join(root, 'aot', 'prelude');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

function run(command, args, cwd, input = '') {
	const result = spawnSync(command, args, { cwd, input, windowsHide: true, encoding: 'utf8', timeout: 30000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

// An independent caller-side fixture. The real emitter supplies these values
// through the layout generated for each target.
const layout = `#define UVM_POINTER_BYTES 8
#define UVM_HEADER_SIZE 8
#define UVM_PRIMITIVE_BITS 4
#define UVM_STR_SIZE 20
#define UVM_SREF_SIZE 16
#define UVM_STR_LEN 8
#define UVM_STR_UNITS 12
#define UVM_STR_HASH 16
#define UVM_IMMORTAL 0x80000000u
#define UVM_HASH_PENDING 1u
#define UVM_JSON_PLAIN 2u
#define UVM_STRIDE 32u
#define UVM_CELL_OFFSET 8u
#define UVM_CELL_VALUE 0u
`;

function metrics(text) {
	const bytes = Buffer.from(text);
	let hash = 2166136261;
	for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
	return [bytes.length, text.length, hash >>> 0, Number(text === 'gamma')].join(' ');
}

function decimals() {
	const rows = [];
	for (const [prefix, bits, signed] of [['i', 32n, true], ['u', 32n, false], ['I', 64n, true], ['U', 64n, false]]) {
		const max = (1n << (signed ? bits - 1n : bits)) - 1n;
		const min = signed ? -max - 1n : 0n;
		const values = new Set([min, min + 1n, max, max - 1n, 0n]);
		for (const p of [1n << 32n, (1n << 32n) * 1000000000n, ...Array.from({ length: 20 }, (_, i) => 10n ** BigInt(i))]) {
			for (const v of [p - 1n, p, p + 1n]) {
				if (v <= max) values.add(v);
				if (signed && -v >= min) values.add(-v);
			}
		}
		for (const value of values) rows.push(prefix + value.toString());
	}
	return rows;
}

test('ABI v10 prelude inlines and agrees with Node strings and integer formatting', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 90000,
}, t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const dir = mkdtempSync(join(root, 'out', 'abi-v10-prelude-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cc = (...args) => run(clang, args, dir);
	const prelude = ['-std=c11', '-O2', '-ffreestanding', '-fno-exceptions', '-emit-llvm', '-c',
		join(source, 'uvm_prelude.c'), '-include', 'layout.h', '-o', 'prelude.bc'];
	writeFileSync(join(dir, 'layout.h'), layout.replace('UVM_STR_HASH 16', 'UVM_STR_HASH 12'));
	const mismatch = spawnSync(clang, prelude, { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 30000 });
	assert.ifError(mismatch.error);
	assert.notEqual(mismatch.status, 0);
	assert.match(mismatch.stderr, /uvm_str\.hash offset/);
	writeFileSync(join(dir, 'layout.h'), layout);
	cc(...prelude);
	cc('-std=c11', '-O0', '-Xclang', '-disable-O0-optnone', '-S', '-emit-llvm', '-D_CRT_SECURE_NO_WARNINGS',
		join(source, 'test_vectors.c'), '-o', 'vectors.ll');
	// LLVM 20 otherwise emits duplicate .loopexit labels in a linked
	// function when round-tripping through text. Real builds emit .o directly.
	cc('-O2', '-fno-discard-value-names', '-Xclang', '-mlink-builtin-bitcode', '-Xclang', 'prelude.bc', '-S', '-emit-llvm', '-x', 'ir',
		'vectors.ll', '-o', 'linked.ll');
	const before = readFileSync(join(dir, 'vectors.ll'), 'utf8');
	const after = readFileSync(join(dir, 'linked.ll'), 'utf8');
	for (const fn of ['retain', 'release', 'sref_retain', 'sref_release', 'sview_of', 'sview_eq_bytes', 'str_eq', 'str_eq_lit', 'str_store', 'str_assign', 'str_is', 'str_is_byte', 'str_count', 'str_light', 'str_ascii', 'str_put', 'str_add', 'str_integer', 'fnv1a',
		'units', 'fmt_u32', 'fmt_i32', 'fmt_u64', 'fmt_i64']) {
		const symbol = '@uvm_' + fn + '(';
		assert.ok(before.includes(symbol), 'fixture must exercise ' + symbol);
		assert.ok(!after.includes(symbol), 'expected full inlining of ' + symbol);
	}
	// A constant kind links only its own formatter.
	const formatters = mode => {
		writeFileSync(join(dir, 'join.ll'), `target triple = "${/^target triple = "(.+)"$/m.exec(before)[1]}"
declare i32 @uvm_str_add(ptr, ptr, ptr, ptr, ptr, i32)
define i32 @first(ptr %c, ptr %q, ptr %d, ptr %a, ptr %b) {
	%r = call i32 @uvm_str_add(ptr %c, ptr %q, ptr %d, ptr %a, ptr %b, i32 ${mode})
	ret i32 %r
}
define i32 @second(ptr %c, ptr %q, ptr %d, ptr %a, ptr %b) {
	%r = call i32 @uvm_str_add(ptr %c, ptr %q, ptr %d, ptr %a, ptr %b, i32 ${mode})
	ret i32 %r
}
`);
		cc('-O2', '-Wno-override-module', '-Xclang', '-mlink-builtin-bitcode', '-Xclang', 'prelude.bc', '-S', '-emit-llvm', '-x', 'ir',
			'join.ll', '-o', 'joined.ll');
		return [...readFileSync(join(dir, 'joined.ll'), 'utf8').matchAll(/^define .*@(decimal\w+|binary\w+|fraction\w+|numeric\w+)\(/gm)].map(m => m[1]).sort();
	};
	assert.deepEqual(formatters(0), []);
	assert.deepEqual(formatters(6 << 3 | 2), ['decimal32']);
	assert.deepEqual(formatters(8 << 3 | 1), ['decimal64']);
	assert.deepEqual(formatters(9 << 3 | 2), ['binary32_digits', 'decimal32', 'fraction_digits']);
	const exe = join(dir, process.platform === 'win32' ? 'vectors.exe' : 'vectors');
	cc('-x', 'ir', 'linked.ll', '-o', exe);
	const numbers = decimals();
	const actual = run(exe, [], dir, numbers.join('\n') + '\n').trimEnd().split(/\r?\n/);
	const texts = ['', 'a', 'gamma', 'Gamma', 'ab\0cd', 'ab\0ce', '\u00e9', '\u20ac', '\u{1f600}', '\u00e9\u{1f600}',
		'dsmmekes', 'vamkpxtr', 'x'.repeat(65536)];
	assert.equal(metrics('dsmmekes'), metrics('vamkpxtr'), 'same-length FNV collision');
	assert.deepEqual(actual, [...texts.map(metrics), ...numbers.map(line => line.slice(1))]);
});
