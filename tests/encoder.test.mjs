// SilicTS quadrature interpreter/native integration. Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource, compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset, patchInstruction } from './package-sections.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', `uvm-runtime${process.platform === 'win32' ? '.exe' : ''}`);
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'encoder-test-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });
const setup = `import {gpio,pcnt,rmt} from '@silicts/hardware';
const encoder=pcnt.openEncoder({pins:{a:4,b:5}});
const generator=rmt.openEncoder({pins:{a:8,b:9},frequencyHz:1000});`;
const source = setup + `const button=gpio.input({pin:6,pull:'up'});
button.attachInterrupt(()=>{
	encoder.clear();generator.generate(10,1);console.log('forward',encoder.read());
	generator.generate(4,-1);console.log('reverse',encoder.read());
},'falling');console.log('ready',encoder.read());`;
function compile(source) {
	const file = join(directory, `${sequence++}.uvm`);
	writeFileSync(file, compileSource(source, { fileName: join(directory, `${sequence}.ts`), target: 'uvm-esp32s3-reference' }));
	return file;
}
function execute(file, commands = [], executable = runtime, native = false) {
	const result = spawnSync(executable, native ? [] : [file], { cwd: root, windowsHide: true, encoding: 'latin1', timeout: 15000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined, result.error?.message);
	assert.doesNotMatch(result.stderr, /panicked at|stack backtrace/);
	return { ...result, replies: decodeOutput(result.stdout) };
}
const commands = ['wire 8 4', 'wire 9 5', 'gpio 6 0', 'gpio 6 1', 'unwire 8', 'unwire 9', 'gpio 6 0', 'reset', 'dispose'];

test('quadrature loopback counts both directions and reset/disposal release resources', () => {
	const result = execute(compile(source), commands);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies[3].logs, ['forward 40', 'reverse 24']);
	assert.deepEqual(result.replies[7].logs, ['forward 0', 'reverse 0']);
	assert.deepEqual(result.replies[8].peripherals, result.replies[0].peripherals);
	assert.deepEqual(result.replies[8].wires, []);
	assert.deepEqual(result.replies[9].peripherals, []);
	assert.equal(result.replies[9].disposed, true);
});

test('signed input injection remains independent of generation and rejects invalid pins', () => {
	const result = execute(compile(setup), ['encoder 4 -17', 'encoder 4 9', 'encoder 8 1', 'encoder 4 0.5', 'snapshot']);
	assert.equal(result.status, 0, result.stderr);
	const position = reply => reply.peripherals.find(p => p.kind === 'encoder').count;
	assert.equal(position(result.replies[1]), -17);
	assert.equal(position(result.replies[2]), -8);
	assert.equal(result.replies[3].type, 'error');
	assert.equal(result.replies[4].type, 'error');
	assert.equal(result.replies.at(-1).faulted, false);
});

test('swapping phase wires reverses position and incomplete loopback does not fabricate counts', () => {
	const swapped = execute(compile(source), ['wire 8 5', 'wire 9 4', 'gpio 6 0']);
	assert.equal(swapped.status, 0, swapped.stderr);
	assert.deepEqual(swapped.replies.at(-1).logs, ['forward -40', 'reverse -24']);
	const incomplete = execute(compile(source), ['wire 8 4', 'gpio 6 0']);
	assert.equal(incomplete.status, 0, incomplete.stderr);
	assert.deepEqual(incomplete.replies.at(-1).logs, ['forward 0', 'reverse 0']);
});

test('encoder waveform calls reject invalid bounds and concurrent reuse without leaking resources', () => {
	for (const action of [
		'generator.generate(0,1);', 'generator.generate(1024,1);', 'generator.generate(0.5,1);',
		'generator.generate(1001,1);', 'generator.start(1);generator.start(-1);',
		'generator.start(1);generator.generate(1,1);',
	]) {
		const result = execute(compile(setup + action));
		assert.notEqual(result.status, 0, action);
		assert.equal(result.replies[0].faulted, true, action);
		assert.deepEqual(result.replies[0].peripherals, [], action);
	}
	// The public int argument truncates before the call. The peripheral's
	// own fractional and NaN checks are covered by its Rust boundary tests.
	const truncated = execute(compile(setup + 'generator.generate(1.5,1);'));
	assert.equal(truncated.status, 0, truncated.stderr);
	assert.equal(truncated.replies[0].peripherals.find(p => p.kind === 'encoder-generator').durationUs, 1000);
	for (const [expression, kind] of [['0', 'int'], ['Math.sqrt(-1)', 'f64']]) {
		assert.throws(() => compile(setup + `generator.start(${expression} as 1);`), /Unsafe type assertion/);
		// Return the raw argument without making typed registers unreachable.
		// A wrong representation must be rejected before hardware is opened.
		const file = join(directory, `${sequence++}.uvm`);
		const { binary, sourceMap } = compileSourceArtifact(setup + `
			function direction(raw:${kind}):1{return 1;}
			generator.start(direction(${expression}));`,
			{ fileName: file + '.ts', target: 'uvm-esp32s3-reference' });
		const id = sourceMap.functions.find(fn => fn.name === 'direction').id;
		const offset = instructionOffset(binary, id);
		const pc = binary.readUInt32LE(offset - 4) - 1;
		assert.equal(binary[offset + pc * 8], OP.RETURN);
		writeFileSync(file, patchInstruction(binary, id, pc, [OP.RETURN, 0]));
		const result = execute(file);
		assert.notEqual(result.status, 0, expression);
		if (kind === 'f64') {
			assert.match(result.stderr, /UVM39 register representation mismatch/);
			assert.equal(result.replies.length, 0);
			continue;
		}
		assert.equal(result.replies[0].faulted, true);
		assert.match(result.replies[0].failure.message, /encoder direction must be 1 or -1/);
		assert.deepEqual(result.replies[0].peripherals, []);
	}
	const stopped = execute(compile(setup + 'generator.stop();generator.start(1);generator.stop();generator.stop();generator.start(-1);generator.stop();'));
	assert.equal(stopped.status, 0, stopped.stderr);
	assert.equal(stopped.replies[0].faulted, false);
});

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('quadrature generation and signed PCNT loopback match LLVM AOT at O0/O2', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	const input = compile(source), interpreted = execute(input, commands);
	assert.equal(interpreted.status, 0, interpreted.stderr);
	for (const opt of ['0', '2']) {
		const app = await buildAot({ input, output: join(directory, `encoder-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`), clang, opt }, { build: opt === '0', quiet: true });
		const native = execute(input, commands, app.output, true);
		assert.equal(native.status, 0, native.stderr);
		assert.deepEqual(native.replies, interpreted.replies);
	}
});
