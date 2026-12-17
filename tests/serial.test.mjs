// uVM serial compiler/runtime integration. No project license selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { packageSections } from './package-sections.mjs';
import { resolveTarget, validateHardwareConfig } from '../hardware/catalog.mjs';
import { nativeSimulatorStub } from './native_simulator_stub.mjs';
import { decodeReplies, packageMetadata } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const target = 'uvm-esp32s3-reference';
const prelude = `import { uart } from '@uvm/hardware';
	const serial = uart.open({port:'UART1',pins:{tx:17,rx:18}});`;
const compile = source => compileSource(source, { fileName: 'main.ts', target });
let temporary;
let simulator;
let sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'serial-test-')); simulator = nativeSimulatorStub(temporary); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
function save(binary) {
	const file = join(temporary, `${sequence++}.uvm`);
	writeFileSync(file, binary);
	return file;
}
function execute(binary, commands = [], args = []) {
	const file = save(binary);
	const result = spawnSync(runtime, [file, ...args], { cwd: root, encoding: 'latin1', timeout: 10000, input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
const sent = (snapshot, port = 1) => snapshot.serialTx.filter(record => record.port === port).map(record => record.data).join('');
function cli(file, args = []) {
	return spawnSync(process.execPath, ['tools/silicts.mjs', 'run', file, '--runtime', runtime, ...args], {
		cwd: root, encoding: 'latin1', timeout: 10000,
		env: { ...process.env, UVM_PYTHON: join(temporary, 'python-does-not-exist'), UVM_SIMULATOR: simulator },
	});
}

test('UART bootstrap packages include board policy while direct App.tsx entries are rejected', () => {
	const binary = compile(prelude);
	assert.equal(binary.toString('ascii', 0, 4), 'UVMe');
	assert.equal(binary.readUInt16LE(4), 40);
	assert.equal(binary.readUInt16LE(6), 40);
	assert.equal(binary.readUInt32LE(12), crc32(binary.subarray(16)));
	const { status, stderr, replies } = execute(binary);
	assert.equal(status, 0, stderr);
	assert.deepEqual(replies[0].application.uarts, [{ port: 1, pins: { tx: 17, rx: 18 }, baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, onReadable: null, onData: null }]);
	assert.deepEqual(replies[0].serial, [{ id: 0, port: 1, rxPending: 0 }]);
	const withoutUart = compile('console.log("without UART");');
	assert.equal(withoutUart.toString('ascii', 0, 4), 'UVMe');
	assert.equal(Object.hasOwn(execute(withoutUart).replies[0].application, 'uarts'), false);
	assert.throws(() => compileSource(`import {View} from '@uvm/ui'; export function App(){return <View/>;}`, { fileName: 'app.tsx' }), /main\.ts bootstrap/);
});

test('display-free UART applications open the serial simulator by default and retain explicit headless execution', () => {
	const file = save(compile(`${prelude} serial.write('Ready');`));
	const automatic = cli(file);
	assert.equal(automatic.status, 0, automatic.stderr);
	assert.match(automatic.stdout, /NATIVE_SIMULATOR/);
	assert.ok(automatic.stdout.trim().split(/\r?\n/).includes('--gui'));
	const headless = cli(file, ['--headless']);
	assert.equal(headless.status, 0, headless.stderr);
	const snapshot = JSON.parse(headless.stdout);
	assert.equal(packageMetadata(runtime, file).application.display, null);
	assert.equal(sent(snapshot), Buffer.from('Ready').toString('hex'));
});

test('serial mappings to undeclared UART controllers fail before launching the simulator', () => {
	const file = save(compile(prelude));
	const invalid = cli(file, ['--serial', 'UART2=tcp:0']);
	assert.equal(invalid.status, 1);
	assert.match(invalid.stderr, /UART2 is not declared/);
	assert.doesNotMatch(invalid.stdout, /NATIVE_SIMULATOR/);
	for (const mapping of ['UART1=auto', 'UART1=pty', 'UART1=COM11:COM12', 'UART1=tcp:0']) {
		const declared = cli(file, ['--serial', mapping]);
		assert.equal(declared.status, 0, declared.stderr);
		assert.match(declared.stdout, /NATIVE_SIMULATOR/);
		assert.ok(declared.stdout.trim().split(/\r?\n/).includes(mapping));
	}
});

test('compiled headless callback echoes all byte values and preserves UTF-8 startup writes through reset', () => {
	const greeting = 'Ready: λ 🌍\r\n';
	const binary = compile(`${prelude}
		import {state} from '@uvm/core';
		serial.write(${JSON.stringify(greeting)});
		serial.onReadable(() => {
			let byte = serial.read();
			while (byte !== null) { serial.write(byte); received.value++; byte = serial.read(); }
			console.log(prefix, received.value);
		});
		const received = state(0);
		const prefix = 'Received:';`);
	const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index)).toString('hex');
	const { status, stderr, replies } = execute(binary, [`serial 1 ${bytes}`, 'snapshot', 'reset', 'dispose', 'serial 1 00', 'reset']);
	assert.equal(status, 0, stderr);
	assert.equal(sent(replies[0]), Buffer.from(greeting).toString('hex'));
	assert.equal(sent(replies[1]), bytes);
	assert.deepEqual(replies[1].logs, ['Received: 256']);
	assert.equal(replies[1].serial[0].rxPending, 0);
	assert.equal(replies[1].states[0].value, 256);
	assert.deepEqual(replies[2].serialTx, []);
	assert.deepEqual(replies[2].logs, []);
	assert.equal(sent(replies[3]), sent(replies[0]));
	assert.equal(replies[3].states[0].value, 0);
	assert.deepEqual(replies[4].serial, []);
	assert.equal(replies[5].type, 'error');
	assert.equal(sent(replies[6]), sent(replies[0]));
});

test('callbacks resolve later handles and route serial bytes by controller rather than resource index', () => {
	const binary = compile(`import {uart} from '@uvm/hardware';
		const incoming = uart.open({port:'UART2',pins:{tx:17,rx:18},baudRate:9600,dataBits:7,parity:'even',stopBits:2});
		incoming.onReadable(() => { let byte = incoming.read(); while(byte !== null){ outgoing.write(byte); byte = incoming.read(); } });
		const outgoing = uart.open({port:'UART0',pins:{tx:15,rx:16}});
		console.log(incoming.read());`);
	const { status, stderr, replies } = execute(binary, ['serial 2 00ff804142', 'serial 0 1122']);
	assert.equal(status, 0, stderr);
	assert.deepEqual(replies[0].logs, ['null']);
	assert.deepEqual(replies[0].application.uarts[0], { port: 2, pins: { tx: 17, rx: 18 }, baudRate: 9600, dataBits: 7, parity: 'even', stopBits: 2, onReadable: 1, onData: null });
	assert.equal(sent(replies[1], 0), '00ff804142');
	assert.equal(replies[1].serial[0].rxPending, 0);
	assert.equal(replies[2].serial[1].rxPending, 2);
	assert.deepEqual(replies[2].serialTx, []);
});

test('UART declarations validate framing, controllers, aliases and pin ownership before encoding', () => {
	const uart = { port: 1, pins: { tx: 17, rx: 18 } };
	const base = { target, uarts: [uart] };
	assert.equal(resolveTarget(target).pins.UART_TX, 17);
	assert.equal(resolveTarget(target).pins.UART_RX, 18);
	for (const changes of [{ port: 3 }, { baudRate: 0 }, { baudRate: 5000001 }, { baudRate: 1.5 }, { dataBits: 9 }, { parity: 'mark' }, { stopBits: 0 }, { onReadable: 4096 }]) {
		assert.throws(() => validateHardwareConfig({ ...base, uarts: [{ ...uart, ...changes }] }), /UART|Unavailable/);
	}
	for (const pins of [{ tx: 17, rx: 17 }, { tx: 19, rx: 18 }, { tx: 17, rx: 35 }]) {
		assert.throws(() => validateHardwareConfig({ ...base, uarts: [{ ...uart, pins }] }), /conflicts|reserved|not exposed/);
	}
	assert.throws(() => validateHardwareConfig({ ...base, uarts: [uart, uart] }), /already open/);
	assert.throws(() => validateHardwareConfig({ ...base, uarts: Array(4).fill(uart) }), /resource limit/);
	assert.throws(() => validateHardwareConfig({ ...base, gpios: [{ pin: 17, direction: 'output' }] }), /conflicts/);
	assert.throws(() => validateHardwareConfig({ ...base, buses: [{ kind: 'i2c', port: 0, pins: { sda: 17, scl: 16 } }] }), /conflicts/);
	assert.throws(() => validateHardwareConfig({ ...base, uarts: [{ ...uart, pins: { tx: 8, rx: 18 } }], display: { driver: 'st7789', width: 320, height: 240 } }), /conflicts/);
});

test('UART registration rejects dynamic subscription, duplicate aliases and unsupported closures', () => {
	for (const [source, message] of [
		[`${prelude} const alias=serial; serial.onReadable(()=>{}); alias.onReadable(()=>{});`, /one onReadable/],
		[`${prelude} if(true){serial.onReadable(()=>{});}`, /entry top level/],
		[`${prelude} function callback(){} serial.onReadable(callback);`, /arrow function/],
		[`${prelude} let shared=1; serial.onReadable(()=>serial.write(shared));`, /capture startup local/],
		[`${prelude} const shared=serial.read(); serial.onReadable(()=>{if(shared!==null)serial.write(shared);});`, /capture startup local/],
		[`${prelude} serial.onReadable(()=>serial.onReadable(()=>{}));`, /entry top level/],
		[`import {uart} from '@uvm/hardware'; const serial=uart.open({port:'UART1',pins:{tx:17,rx:18},baudRate:0});`, /baud rate/],
		[`${prelude} serial.write(true);`, /not assignable/],
	]) assert.throws(() => compile(source), message);
});

test('UART I/O cannot appear in a reactive binding', () => {
	assert.throws(() => compileSource(`${prelude}
		import {createDisplay} from '@uvm/display'; import {View,Text,render} from '@uvm/ui';
		const display=createDisplay({driver:'st7789',width:320,height:240});
		function Screen(){return <View><Text>{serial.read()}</Text></View>;}
		render(Screen,{display});`, { fileName: 'main.tsx', target }), /Reactive bindings cannot call/);
});

test('runtime rejects invalid UART callback references from otherwise checksummed compiler output', () => {
	const binary = compile(`${prelude} serial.onReadable(()=>{serial.write('echo');});`);
	const uarts = packageSections(binary).uarts;
	assert.equal(binary.readUInt16LE(uarts), 1);
	assert.equal(binary.readUInt16LE(uarts + 2 + 12), 1, 'Mutate the declared onReadable function, not UART framing');
	binary.writeUInt16LE(65534, uarts + 2 + 12);
	binary.writeUInt32LE(crc32(binary.subarray(16)), 12);
	const { status, stderr, replies } = execute(binary);
	assert.equal(status, 1);
	assert.match(stderr, /invalid UART controller or serial configuration/i);
	assert.deepEqual(replies, []);
});

test('compiled UART handlers obey byte, transmit and instruction limits', () => {
	// The u8 argument applies implicit integer wrapping and float truncation.
	// Use an explicit checked conversion when the caller must reject bad bytes.
	const converted = execute(compile(`${prelude} serial.write(-1); serial.write(256); serial.write(1.5);`));
	assert.equal(converted.status, 0, converted.stderr);
	assert.equal(sent(converted.replies[0]), 'ff0001');
	for (const value of [-1, 256, 1.5]) {
		const result = execute(compile(`${prelude} serial.write(u8(${value}));`));
		assert.equal(result.status, 1);
		assert.equal(result.replies[0].faulted, true);
		assert.equal(result.replies[0].failure.kind, 'runtime');
		assert.match(result.replies[0].failure.message, Number.isInteger(value) ? /conversion is out of range/ : /conversion requires a finite integral value/);
		assert.deepEqual(result.replies[0].serialTx, []);
	}
	const endless = execute(compile(`${prelude} serial.onReadable(()=>{while(true){}});`), ['serial 1 01', 'reset'], ['--budget', '100']);
	assert.equal(endless.status, 0, endless.stderr);
	assert.equal(endless.replies[1].type, 'snapshot');
	assert.equal(endless.replies[1].faulted, true);
	assert.match(endless.replies[1].failure.message, /budget|instruction/i);
	assert.equal(endless.replies[2].type, 'snapshot');
	assert.equal(endless.replies[2].faulted, false);
	const oversized = execute(compile(`${prelude} serial.onReadable(()=>{serial.write(${JSON.stringify('x'.repeat(40000))}); serial.write(${JSON.stringify('y'.repeat(40000))});});`), ['serial 1 01']);
	assert.equal(oversized.status, 1);
	assert.equal(oversized.replies[1].type, 'snapshot');
	assert.equal(oversized.replies[1].faulted, true);
	assert.equal(oversized.replies[1].failure.kind, 'runtime');
	assert.match(oversized.replies[1].failure.message, /serial|transmit|TX|limit/i);
	assert.deepEqual(oversized.replies[1].serialTx, []);
});
