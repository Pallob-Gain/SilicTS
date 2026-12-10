// uVM mutable buffer package validation. Project license not yet selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePackage, OP } from '../compiler/bytecode.mjs';
import { guiFixture } from './package-fixtures.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', `uvm-runtime${process.platform === 'win32' ? '.exe' : ''}`);
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'buffer-package-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });

function fixture() {
	return {
		minimumVersion: 11, constants: ['startup', 'helper', null, '', '{}', 'binding', 4], states: [],
		functions: [
			{ name: 0, registers: 3, instructions: [[OP.CONST, 0, 6, 0], [OP.BUFFER_OP, 1, 0, 1 << 16], [OP.CONST, 2, 2, 0], [OP.RETURN, 2, 0, 0]] },
			{ name: 1, registers: 3, instructions: [[OP.CONST, 0, 2, 0], [OP.RETURN, 0, 0, 0]] },
		],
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
	assert.doesNotMatch(result.stderr, /panicked at|stack backtrace/);
	return result;
}
function rejects(program, pattern = /invalid|buffer|argument|register|opcode|binding/i) {
	const result = inspect(encodePackage(program));
	assert.notEqual(result.status, 0, result.stdout);
	assert.match(result.stderr, pattern);
}

test('UVMB buffer operations require version 11 and preserve UVM10 metadata compatibility', () => {
	const good = encodePackage(fixture());
	assert.equal(good.toString('ascii', 0, 4), 'UVMB');
	assert.equal(good.readUInt16LE(4), 11);
	assert.equal(inspect(good).status, 0);
	const old = Buffer.from(good); old.write('UVMA', 0); old.writeUInt16LE(10, 4); old.writeUInt16LE(10, 6);
	const rejected = inspect(old);
	assert.notEqual(rejected.status, 0);
	assert.match(rejected.stderr, /instruction|opcode|version|buffer/i);
	const legacy = fixture(); legacy.minimumVersion = 10; legacy.functions[0].instructions.splice(1, 1);
	assert.equal(inspect(encodePackage(legacy)).status, 0);
});

test('UVMB validates every buffer suboperation argument count and register window', () => {
	const arities = [1, 3, 4, 1, 1, 1, 1, 2, 3, 3, 3, 5, 3, 4, 1, 4, 3, 3, null, 2, 1, 1, 5, 5, 2, 2, 4, 5, 2, 2, 2];
	for (let operation = 0; operation < arities.length; operation++) {
		const program = fixture();
		const count = arities[operation] === null ? 0 : arities[operation] - 1;
		program.functions[0].instructions[1] = [OP.BUFFER_OP, 1, operation, count << 16];
		rejects(program);
	}
	for (const [operation, window] of [[31, 1 << 16], [65535, 1 << 16], [0, (1 << 16) | 3], [18, 33 << 16], [0, 2 << 16]]) {
		const program = fixture(); program.functions[0].instructions[1] = [OP.BUFFER_OP, 1, operation, window]; rejects(program);
	}
});

test('UVMB requires initialized arguments including every variadic concatenation input', () => {
	let program = fixture();
	program.functions[0].instructions[1] = [OP.BUFFER_OP, 1, 0, (1 << 16) | 2];
	rejects(program, /uninitialized register/i);
	program = fixture();
	program.functions[0].instructions[1] = [OP.BUFFER_OP, 1, 18, 3 << 16];
	rejects(program, /uninitialized register/i);
});

test('UVMB rejects buffer operations directly and transitively in reactive bindings', () => {
	for (const indirect of [false, true]) {
		const program = fixture();
		program.application.display = { driver: 'virtual', width: 64, height: 64, connection: null };
		program.widgets = [{ kind: 0, parent: 65535, text: 3, style: 4 }, { kind: 1, parent: 0, text: 3, style: 4 }];
		program.functions[1].instructions = [[OP.CONST, 0, 6, 0], [OP.BUFFER_OP, 1, 0, 1 << 16], [OP.CONST, 2, 3, 0], [OP.RETURN, 2, 0, 0]];
		if (indirect) {
			program.functions.push({ name: 5, registers: 1, instructions: [[OP.CALL, 0, 1, 0], [OP.RETURN, 0, 0, 0]] });
			program.bindings.push({ widget: 1, fn: 2 });
		} else program.bindings.push({ widget: 1, fn: 1 });
		rejects(guiFixture(program), /binding/i);
	}
});
