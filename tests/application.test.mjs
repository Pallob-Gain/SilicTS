// uVM configured-application compiler/runtime/CLI integration. No project license selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFile, compileSource } from '../compiler/index.mjs';
import { nativeSimulatorStub } from './native_simulator_stub.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const target = 'uvm-esp32s3-reference';
let temporary;
let sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'application-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
function save(binary) { const file = join(temporary, `${sequence++}.uvm`); writeFileSync(file, binary); return file; }
function execute(file, commands = [], args = []) {
	const result = spawnSync(runtime, [file, ...args], { cwd: root, encoding: 'latin1', timeout: 10000, input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
function cli(args, env = {}) { return spawnSync(process.execPath, ['tools/silicts.mjs', ...args, '--runtime', runtime], { cwd: root, encoding: 'utf8', timeout: 10000, env: { ...process.env, ...env } }); }

test('main.ts counter carries reference wiring and executes imported UI bytecode', () => {
	const path = save(compileFile(join(root, 'examples/counter/src/main.ts'), { target }));
	const result = execute(path, ['click 3', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies.map(reply => reply.states[0].value), [0, 1, 0]);
	const app = result.replies[0].application;
	assert.equal(app.target, target);
	assert.deepEqual(app.buses[0].pins, { sck: 12, mosi: 11, miso: null });
	assert.equal(app.display.width, 320);
	assert.equal(app.display.connection.bus, 0);
	assert.equal(result.replies[0].widgets.length, 6);
});

test('display-free package initializes GPIO, supports input injection, disposes and resets', () => {
	const file = save(compileFile(join(root, 'examples/headless/src/main.ts'), { target }));
	const { status, stderr, replies } = execute(file, ['gpio 6 0', 'gpio 7 0', 'dispose', 'snapshot', 'reset']);
	assert.equal(status, 0, stderr);
	assert.deepEqual(replies[0].logs, ['Display-free application started', 'true', 'true']);
	assert.deepEqual(replies[0].widgets, []);
	assert.equal(replies[0].application.display, null);
	assert.equal(replies[1].gpio[1].value, false);
	assert.equal(replies[2].type, 'error');
	assert.deepEqual(replies[3].gpio, []);
	assert.deepEqual(replies[4].logs, []);
	assert.deepEqual(replies[5].gpio.map(gpio => gpio.value), [true, true]);
	assert.deepEqual(replies[5].logs, replies[0].logs);
	const automatic = cli(['run', file], { UVM_PYTHON: join(temporary, 'python-does-not-exist'), UVM_SIMULATOR: join(temporary, 'simulator-not-needed') });
	assert.equal(automatic.status, 0, automatic.stderr);
	// The CLI ran it headless (no window); the package itself declares no display.
	assert.deepEqual(JSON.parse(automatic.stdout).logs, ['Display-free application started', 'true', 'true']);
	assert.equal(JSON.parse(cli(['inspect', file]).stdout).application.display, null);
});

test('inspect validates without running a failing startup; no display cannot accept GUI options', () => {
	const file = save(compileSource('while (true) {}', { fileName: 'main.ts' }));
	const inspect = cli(['inspect', file]);
	assert.equal(inspect.status, 0, inspect.stderr);
	assert.equal(JSON.parse(inspect.stdout).type, 'package');
	assert.equal(execute(file, [], ['--budget', '10']).status, 1);
	const preview = cli(['run', file, '--display', '320x240']);
	assert.equal(preview.status, 1);
	assert.match(preview.stderr, /has no display/);
});

test('default SPI wiring and explicit I2C display survive compiler-to-runtime validation', () => {
	const files = { 'app.tsx': 'import { View } from "@uvm/ui"; export function App() { return <View/>; }' };
	const common = 'import { createDisplay } from "@uvm/display"; import { render } from "@uvm/ui"; import { App } from "./app";';
	const spi = compileSource(`${common} const display = createDisplay({driver:'st7789',width:320,height:240}); render(App,{display});`, { fileName: 'main.ts', files, target });
	assert.equal(execute(save(spi)).replies[0].application.display.connection.dc, 9);
	const i2c = compileSource(`${common} import { i2c } from '@uvm/hardware'; const bus = i2c.open({port:'I2C0',pins:{sda:4,scl:5}}); const display = createDisplay({driver:'ssd1306',width:128,height:64,connection:{bus,address:0x3c}}); render(App,{display});`, { fileName: 'main.ts', files, target });
	const result = execute(save(i2c));
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[0].application.display.connection.kind, 'i2c');
	assert.equal(result.replies[0].application.buses[0].frequencyHz, 400000);
});

test('runtime needs no application source and CLI rejects target rebinding', () => {
	const source = join(temporary, 'main.ts');
	writeFileSync(source, 'console.log("compiled only");');
	const file = save(compileFile(source));
	rmSync(source);
	assert.deepEqual(execute(file).replies[0].logs, ['compiled only']);
	const invalid = cli(['run', file, '--target', target]);
	assert.equal(invalid.status, 1);
	assert.match(invalid.stderr, /only supported by build/);
	const counter = save(compileFile(join(root, 'examples/counter/src/main.ts'), { target }));
	const wrongHardware = cli(['run', counter, '--hardware', 'desktop']);
	assert.equal(wrongHardware.status, 1);
	assert.match(wrongHardware.stderr, /cannot change its compiled target/);
});

test('global console.log joins scalars and evaluates arguments once in source order', () => {
	const binary = compileSource(`import { state } from '@uvm/core';
		const count = state(0);
		console.log();
		console.log('values', 0, -0, false, true, null);
		console.log('order', count.value++, count.value++, count.value);
		console.log('%s', 'literal');
	`, { fileName: 'main.ts' });
	const result = execute(save(binary), ['snapshot', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies[0].logs, ['', 'values 0 0 false true null', 'order 0 1 2', '%s literal']);
	assert.equal(result.replies[0].states[0].value, 2);
	assert.deepEqual(result.replies[1].logs, []);
	assert.deepEqual(result.replies[2].logs, result.replies[0].logs);
});

test('console.log in imported component handlers executes in the VM and stays protocol data', () => {
	const binary = compileSource(`import { createDisplay } from '@uvm/display';
		import { render } from '@uvm/ui'; import { App } from './app';
		const display = createDisplay({driver:'virtual',width:320,height:240});
		render(App, {display});`, { fileName: 'main.ts', files: {
		'app.tsx': `import { View, Text, Button } from '@uvm/ui'; import { state } from '@uvm/core';
			export function App() { const count = state(0); return <View>
				<Text>{count.value}</Text><Button onClick={() => { count.value++; console.log('Count:', count.value); }}>Go</Button>
			</View>; }`,
	} });
	const result = execute(save(binary), ['click 2', 'click 2', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies.map(reply => reply.logs), [[], ['Count: 1'], ['Count: 2'], []]);
	assert.deepEqual(result.replies.map(reply => reply.states[0].value), [0, 1, 2, 0]);
});

test('console.log remains bounded for empty entries and joined output', () => {
	const endless = execute(save(compileSource('while (true) { console.log(); }', { fileName: 'main.ts' })));
	assert.equal(endless.status, 1);
	assert.equal(endless.replies.length, 1);
	assert.equal(endless.replies[0].faulted, true);
	assert.equal(endless.replies[0].failure.kind, 'runtime');
	assert.match(endless.replies[0].failure.message, /log limit/);
	assert.equal(endless.replies[0].logs.length, 256);
	assert.deepEqual(endless.replies[0].logLevels, Array(256).fill('log'));
	const source = `console.log(${JSON.stringify('x'.repeat(40000))}, ${JSON.stringify('y'.repeat(40000))});`;
	const oversized = execute(save(compileSource(source, { fileName: 'main.ts' })));
	assert.equal(oversized.status, 1);
	assert.equal(oversized.replies.length, 1);
	assert.equal(oversized.replies[0].faulted, true);
	assert.equal(oversized.replies[0].failure.kind, 'runtime');
	assert.match(oversized.replies[0].failure.message, /string.*65536|string.*limit/);
	assert.deepEqual(oversized.replies[0].logs, []);
});

test('peripheral input changes reach compiled handlers and drive outputs without resetting resources', () => {
	const file = save(compileFile(join(root, 'examples/peripherals/src/main.tsx'), { target }));
	const { status, stderr, replies } = execute(file, ['gpio 6 0', 'click 4', 'gpio 6 1', 'click 4', 'reset']);
	assert.equal(status, 0, stderr);
	assert.deepEqual(replies[0].application.buses.map(bus => bus.kind), ['spi', 'i2c']);
	assert.equal(replies[0].application.display.driver, 'st7789');
	assert.deepEqual(replies[0].states.map(state => state.value), ['Not sampled', false, 0]);
	assert.equal(replies[1].metrics.instructions, 0);
	assert.deepEqual(replies[1].states, replies[0].states);
	assert.deepEqual(replies[2].states.map(state => state.value), ['LOW', false, 1]);
	assert.deepEqual(replies[2].logs, ['GPIO6: false GPIO7: false']);
	assert.equal(replies[3].gpio.find(gpio => gpio.pin === 6).value, true);
	assert.equal(replies[3].gpio.find(gpio => gpio.pin === 7).value, false);
	assert.deepEqual(replies[3].states, replies[2].states);
	assert.deepEqual(replies[4].states.map(state => state.value), ['HIGH', true, 2]);
	assert.equal(replies[4].gpio.find(gpio => gpio.pin === 7).value, true);
	assert.deepEqual(replies[4].logs, ['GPIO6: true GPIO7: true']);
	assert.deepEqual(replies[5].states, replies[0].states);
	assert.deepEqual(replies[5].gpio, replies[0].gpio);
});

test('--gui opts display-free packages into the hardware inspector without inventing a display', () => {
	const file = save(compileFile(join(root, 'examples/headless/src/main.ts'), { target }));
	const simulator = nativeSimulatorStub(temporary);
	const forced = cli(['run', file, '--gui'], { UVM_PYTHON: join(temporary, 'python-does-not-exist'), UVM_SIMULATOR: simulator });
	assert.equal(forced.status, 0, forced.stderr);
	assert.match(forced.stdout, /NATIVE_SIMULATOR/);
	assert.ok(forced.stdout.trim().split(/\r?\n/).includes('--gui'));
	const invalidDisplay = cli(['run', file, '--gui', '--display', '320x240']);
	assert.equal(invalidDisplay.status, 1);
	assert.match(invalidDisplay.stderr, /has no display/);
	const contradictory = cli(['run', file, '--gui', '--headless']);
	assert.equal(contradictory.status, 1);
	assert.match(contradictory.stderr, /either --gui or --headless/);
});
