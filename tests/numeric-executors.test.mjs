// SilicTS N1 reference checks against emitted UVM40. Project license not yet selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { runtime } from './thread-fixtures.mjs';
import { numericCases, sourceForms } from './reference/numeric-cases.mjs';
import { asBits, evaluate } from './reference/numeric-model.mjs';

const suffix = process.platform === 'win32' ? '.exe' : '';
const compile = (source, pointer) => compileSourceArtifact(source, {
	fileName: 'numeric-probe.ts',
	target: pointer === 64 ? 'desktop' : 'uvm-esp32s3-reference',
});
function directory(t) {
	mkdirSync('out', { recursive: true });
	const dir = mkdtempSync(join('out', 'numeric-probe-'));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}
function execute(executable, args, trap = false) {
	const run = spawnSync(executable, args, { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 30000 });
	assert.ifError(run.error);
	const frames = decodeOutput(run.stdout);
	assert.equal(run.status, trap ? 1 : 0, run.stderr || JSON.stringify(frames[0]?.failure));
	assert.equal(frames.length, 1);
	assert.equal(frames[0].faulted, trap);
	return frames[0];
}

// Decimal integer text is exact. Read floating bits through a second view so
// signed zero and the last bit are observable. NaN payloads are unspecified.
function program(cases) {
	let source = [
		'function bits32(x:f32) { if (x !== x) return "NaN"; const a=new PackedArray<f32>([x]); return String(new PackedArray<u32>(a.buffer)[0]); }',
		'function bits64(x:f64) { if (x !== x) return "NaN"; const a=new PackedArray<f64>([x]); return String(new PackedArray<u64>(a.buffer)[0]); }',
	].join('\n') + '\n';
	const expected = [];
	// Bound each function's register pressure and the number of log entries.
	for (let offset = 0; offset < cases.length; offset += 3) {
		source += 'function probe' + offset + '() {\n';
		const args = [], values = [];
		for (const item of cases.slice(offset, offset + 3)) {
			const result = evaluate(item);
			for (const { source: probe } of Object.values(sourceForms(item))) {
				const id = args.length, resultName = 'r' + id;
				source += probe.slice(0, probe.indexOf('console.log(actual)'))
					.replaceAll('actual', resultName).replaceAll('lhs', 'lhs' + id);
				if (['f32', 'f64'].includes(result.kind)) {
					args.push('bits' + result.kind.slice(1) + '(' + resultName + (item.op === 'parse' ? '!' : '') + ')');
					values.push(Number.isNaN(result.value) ? 'NaN' : String(asBits(result)));
				} else {
					args.push(resultName);
					values.push(String(result.value));
				}
			}
		}
		source += 'console.log(' + args.join(',') + ');\n}\nprobe' + offset + '();\n';
		expected.push(values.join(' '));
	}
	return { source, expected };
}

function compare(label, frame, cases, expected) {
	assert.equal(frame.logs.length, expected.length, label);
	for (const [i, line] of expected.entries()) {
		if (frame.logs[i] !== line)
			assert.equal(frame.logs[i], line, label + ' (literal, packed) ' + inspect(cases.slice(i * 3, i * 3 + 3)));
	}
}

const cases = [...numericCases()];
test('N1 reference values from literals and packed reads match the interpreter and LLVM O0/O2', { timeout: 600000 }, async t => {
	const dir = directory(t);
	let build = process.env.UVM_TEST_AOT_NO_BUILD !== '1', clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.diagnostic('Interpreter only. ' + error.message);
	}
	for (const pointer of [32, 64]) {
		const rows = cases.filter(row => (row.pointer ?? 32) === pointer && !evaluate(row).error);
		const { source, expected } = program(rows);
		const input = join(dir, 'matrix-' + pointer + '.uvm');
		writeFileSync(input, compile(source, pointer).binary);
		compare('interpreter', execute(runtime, [input]), rows, expected);
		t.diagnostic(pointer + '-bit target, ' + rows.length + ' cases in both forms');
		if (!clang) continue;
		for (const opt of ['0', '2']) {
			const output = join(dir, 'matrix-' + pointer + '-' + opt + suffix);
			await buildAot({ input, output, opt, clang }, { quiet: true, build });
			build = false;
			compare('LLVM -O' + opt, execute(output, []), rows, expected);
		}
	}
});

test('N1 isolated reference traps identify the exact failing operation in both forms', t => {
	const input = join(directory(t), 'trap.uvm');
	for (const item of cases) {
		const { error } = evaluate(item);
		if (!error) continue;
		for (const { source, line, column } of Object.values(sourceForms(item))) {
			const { binary, sourceMap } = compile(source, item.pointer);
			writeFileSync(input, binary);
			const { failure } = execute(runtime, [input], true);
			const expected = error === 'division by zero' ? /division by zero/ :
				item.op === 'trunc' && !Number.isFinite(item.a.value) ? /cannot truncate a non-finite value/ : /conversion/;
			assert.match(failure.message, expected, source);
			const fn = sourceMap.functions.find(f => f.name === failure.function);
			const position = fn.positions.findLast(location => location.pc <= failure.pc);
			assert.deepEqual([position.line, position.column], [line, column], source);
		}
	}
});

test('an asserted literal keeps its inferred integer or float kind', t => {
	const dir = directory(t), file = join(dir, 'asserted.uvm');
	const { binary } = compile(`
		class Level { static readonly table = { low: 5 as const, high: 7 as const }; static step = 9 as const; own = <const>11; }
		function half(value: int): string { return String(value / 2); }
		function record() { return { width: 3 as const }; }
		let later = 13 as const, checked = (15 satisfies int), single = 2.5 as const;
		const seen = [half(Level.table.low), half(Level.table.high), half(Level.step), half(new Level().own),
			half(record().width), half(later), half(checked), String(single / 2)];
		console.log(seen.join(' '));
	`, 64);
	writeFileSync(file, binary);
	assert.deepEqual(execute(runtime, [file]).logs, ['2 3 4 5 1 6 7 1.25']);
});
