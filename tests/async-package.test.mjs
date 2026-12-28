// uVM async package validation regressions. Project license not yet selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, OP } from '../compiler/bytecode.mjs';
import { encodeFixture, guiFixture } from './package-fixtures.mjs';
import { packageSections } from './package-sections.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', `uvm-runtime${process.platform === 'win32' ? '.exe' : ''}`);
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'async-package-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });

function fixture() {
	const instructions = [[OP.CONST, 0, 2, 0], [OP.RETURN, 0, 0, 0]];
	return {
		constants: ['startup', 'worker', null, '', '{}', 'binding'], states: [],
		functions: [0, 1].map(name => ({ name, registers: 3, instructions: instructions.map(code => [...code]), async: false, captureCount: 0 })),
		widgets: [], bindings: [], events: [], startup: 0,
		application: { target: 'desktop', chip: 'desktop', revision: '1', buses: [], gpios: [], uarts: [], display: null },
		handlers: [], assets: [], imageRefs: [], propertyBindings: [], progress: [], dataCallbacks: [],
		callables: [{ fn: 1, arity: 0 }], nativeImports: [],
	};
}
function inspect(binary) {
	const input = join(directory, `${sequence++}.uvm`); writeFileSync(input, binary);
	const result = spawnSync(runtime, [input, '--inspect'], { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 10000 });
	assert.equal(result.error, undefined, result.error?.message);
	return result;
}
function rejects(program, message = /invalid|uninitialized|binding|capture|async|synchronous/i) {
	const result = inspect(encodeFixture(program));
	assert.notEqual(result.status, 0, result.stdout);
	assert.match(result.stderr, message);
	assert.doesNotMatch(result.stderr, /panicked at|stack backtrace/);
}

test('UVM40 metadata rejects invalid counts, flags and capture ownership before execution', () => {
	const good = encodeFixture(fixture());
	assert.equal(inspect(good).status, 0);
	const { captures } = packageSections(good);
	for (const mutate of [
		binary => binary.writeUInt16LE(3, captures),
		binary => binary.writeUInt8(4, captures + 5),
		binary => binary.writeUInt8(1, captures + 4),
	]) {
		const binary = Buffer.from(good); mutate(binary); binary.writeUInt32LE(crc32(binary.subarray(16)), 12);
		const result = inspect(binary); assert.notEqual(result.status, 0); assert.match(result.stderr, /invalid.*(?:metadata|flags|capture)/i);
	}
});

test('UVM40 call kinds and capture windows must match the declared target', () => {
	for (const mutate of [
		program => { program.functions[0].instructions.unshift([OP.CLOSURE, 0, 99, 0]); },
		program => { program.callables[0].arity = 1; program.functions[1].captureCount = 1; program.functions[0].instructions.unshift([OP.CLOSURE, 0, 1, 0]); },
		program => { program.functions[0].instructions.unshift([OP.ASYNC_CALL, 0, 1, 0]); },
		program => { program.functions[1].async = true; program.functions[0].instructions.unshift([OP.CALL, 0, 1, 0]); },
		program => { program.callables[0].arity = 1; program.functions[1].captureCount = 1; program.functions[0].instructions.splice(1, 0, [OP.CALL, 1, 1, 0]); },
	]) { const program = fixture(); mutate(program); rejects(program); }
});

test('UVM40 await and captures retain definite initialization across rejection edges', () => {
	let program = fixture();
	program.functions[0].instructions.splice(1, 0, [OP.AWAIT, 0, 0, 0]);
	rejects(program);
	program = fixture(); program.callables[0].arity = 1; program.functions[1].captureCount = 1;
	program.functions[0].instructions.unshift([OP.CLOSURE, 0, 1, (1 << 16) | 1]);
	rejects(program, /uninitialized register/);
	program = fixture(); program.functions[0].async = true;
	program.functions[0].instructions = [[OP.CONST, 0, 2, 0], [OP.AWAIT, 1, 0, 0], [OP.RETURN, 1, 0, 0], [OP.RETURN, 1, 0, 0]];
	program.handlers = [{ function: 0, start: 1, end: 2, catchPC: 3, catchRegister: 2 }];
	rejects(program, /uninitialized register/);
});

test('UVM40 bindings cannot hide callback creation behind an ordinary helper', () => {
	const program = fixture();
	program.application.display = { driver: 'virtual', width: 64, height: 64, connection: null };
	program.widgets = [{ kind: 0, parent: 65535, text: 3, style: 4 }, { kind: 1, parent: 0, text: 3, style: 4 }];
	program.functions[1].instructions.unshift([OP.CLOSURE, 0, 1, 0]);
	program.functions.push({ name: 5, registers: 1, instructions: [[OP.CALL, 0, 1, 0], [OP.RETURN, 0, 0, 0]] });
	program.bindings.push({ widget: 1, fn: 2 });
	rejects(guiFixture(program), /binding call graph/);
});
