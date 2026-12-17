// uVM peripheral package validation against checksum-valid malformed inputs.
// Project license not yet selected.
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
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', `uvm-runtime${process.platform === 'win32' ? '.exe' : ''}`);
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'gpio-package-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });

const peripheral = (kind, pin, fields = {}) => ({ kind, pin, channel: 0, frequency: 0, resolution: 0,
	initialDuty: 0, filterNs: 0, attenuation: 0, ...fields });
function fixture() {
	return {
		constants: ['startup', 'edge', null, '', '{}', 'binding', 'helper', 0], states: [],
		functions: [
			{ name: 0, registers: 1, instructions: [[OP.CONST, 0, 2, 0], [OP.RETURN, 0, 0, 0]] },
			{ name: 1, registers: 1, instructions: [[OP.NATIVE_CALL, 0, 0, 0], [OP.RETURN, 0, 0, 0]] },
			{ name: 5, registers: 1, instructions: [[OP.CONST, 0, 2, 0], [OP.RETURN, 0, 0, 0]] },
		],
		widgets: [], bindings: [], events: [], startup: 0,
		application: { target: 'uvm-esp32s3-reference', chip: 'esp32s3', revision: '1', buses: [],
			gpios: [{ pin: 6, direction: 'input', initial: true, pull: 'up', onChange: 1, edge: 'both', debounceMs: 30 },
				{ pin: 7, direction: 'output', initial: false, pull: 'none' }],
			peripherals: [peripheral('adc', 1, { resolution: 12, attenuation: 3 })], uarts: [], display: null },
		handlers: [], assets: [], imageRefs: [], propertyBindings: [], progress: [], dataCallbacks: [], callables: [],
		nativeImports: [{ name: 'uvm.gpio.eventLevel', version: 1 }],
	};
}
function inspect(binary) {
	const input = join(directory, `${sequence++}.uvm`); writeFileSync(input, binary);
	const result = spawnSync(runtime, [input, '--inspect'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 });
	assert.equal(result.error, undefined, result.error?.message);
	assert.doesNotMatch(result.stderr, /panicked at|stack backtrace/);
	return result;
}
function rejects(binary, pattern = /invalid|unsupported|reserved|unavailable|duplicate|multiple|callback|binding|version|limit|trailing/i) {
	const result = inspect(Buffer.isBuffer(binary) ? binary : encodeFixture(binary));
	assert.notEqual(result.status, 0, result.stdout);
	assert.match(result.stderr, pattern);
}
function checked(binary) {
	binary.writeUInt32LE(binary.length - 16, 8);
	binary.writeUInt32LE(crc32(binary.subarray(16)), 12);
	return binary;
}

test('UVM40 requires matching peripheral package and native ABI versions', () => {
	const good = encodeFixture(fixture());
	assert.equal(good.toString('ascii', 0, 4), 'UVMe');
	assert.equal(inspect(good).status, 0);
	const mismatch = Buffer.from(good); mismatch.writeUInt16LE(11, 4);
	rejects(mismatch, /version|ABI/i);
	const downgraded = Buffer.from(good); downgraded.write('UVMc'); downgraded.writeUInt16LE(38, 4); downgraded.writeUInt16LE(38, 6);
	rejects(downgraded, /version|magic|UVM40/i);
	for (const name of ['uvm.peripheral.handle', 'uvm.adc.read', 'uvm.pwm.setDuty', 'uvm.pwm.readDuty',
		'uvm.pcnt.read', 'uvm.pcnt.clear', 'uvm.rmt.transmit', 'uvm.gpio.eventLevel', 'uvm.gpio.setMode', 'uvm.gpio.getMode']) {
		const program = fixture(); program.nativeImports[0] = { name, version: 65535 };
		rejects(program, /native import/i);
	}
});

test('UVM40 verifies peripheral kinds, channels, field ranges and physical pin ownership', () => {
	const ledc = peripheral('ledc', 4, { frequency: 1000, resolution: 10 });
	const pcnt = peripheral('pcnt', 15, { resolution: 1, filterNs: 1000 });
	const motor = peripheral('mcpwm', 8, { frequency: 20000 });
	const rmt = peripheral('rmt', 16, { frequency: 1000000 });
	for (const record of [ledc, pcnt, motor, rmt]) {
		const program = fixture(); program.application.peripherals = [record];
		assert.equal(inspect(encodeFixture(program)).status, 0);
	}
	for (const record of [
		peripheral('adc', 1, { resolution: 12, channel: 1 }),
		peripheral('adc', 11, { resolution: 12, channel: 10 }),
		peripheral('adc', 1, { resolution: 12, attenuation: 4 }),
		peripheral('adc', 1, { resolution: 12, frequency: 1 }),
		{ ...ledc, channel: 4 }, { ...ledc, resolution: 0 }, { ...ledc, frequency: 1 },
		{ ...ledc, frequency: 40000, resolution: 14 }, { ...ledc, initialDuty: NaN },
		{ ...ledc, initialDuty: 1.001 }, { ...ledc, pin: 19 }, { ...ledc, pin: 64 },
		{ ...pcnt, channel: 4 }, { ...pcnt, filterNs: 10001 }, { ...pcnt, resolution: 3 },
		{ ...motor, channel: 2 }, { ...motor, frequency: 1234 }, { ...motor, resolution: 1 },
		{ ...rmt, channel: 4 }, { ...rmt, frequency: 2000000 }, { ...rmt, initialDuty: 0.5 },
	]) { const program = fixture(); program.application.peripherals = [record]; rejects(program); }
	for (const resources of [
		[peripheral('adc', 6, { channel: 5, resolution: 12 })],
		[ledc, { ...ledc, pin: 5 }],
		[ledc, { ...rmt, pin: 4 }],
	]) { const program = fixture(); program.application.peripherals = resources; rejects(program, /duplicate|multiple/i); }
	const unknown = encodeFixture(fixture()); unknown[packageSections(unknown).peripherals + 2] = 255;
	rejects(checked(unknown), /unknown peripheral resource/i);
});

test('UVM40 bounds peripheral/callback tables and rejects malformed or truncated entries', () => {
	const good = encodeFixture(fixture());
	const tooMany = Buffer.from(good); tooMany.writeUInt16LE(33, packageSections(good).peripherals);
	rejects(checked(tooMany), /peripheral|limit|many/i);
	const irqCount = Buffer.from(good); irqCount.writeUInt16LE(65, packageSections(good).gpioCallbacks);
	rejects(checked(irqCount), /GPIO|limit|many/i);
	rejects(checked(Buffer.from(good.subarray(0, good.length - 1))), /truncated|end|bounds|EOF/i);
	const trailing = checked(Buffer.concat([good, Buffer.from([0])]));
	rejects(trailing, /trailing/i);
});

test('UVM40 rejects invalid GPIO callback targets, output pins, duplicates and edge/debounce metadata', () => {
	const good = encodeFixture(fixture());
	const start = packageSections(good).gpioCallbacks + 2;
	for (const [offset, value, size] of [[0, 2, 2], [0, 1, 2], [2, 65535, 2], [2, 0, 2], [4, 0, 1], [4, 4, 1], [5, 60001, 2]]) {
		const bad = Buffer.from(good);
		if (size === 1) bad.writeUInt8(value, start + offset);
		else bad.writeUInt16LE(value, start + offset);
		rejects(checked(bad), /GPIO|callback|function/i);
	}
	const duplicate = Buffer.concat([good.subarray(0, start + 7), good.subarray(start)]);
	duplicate.writeUInt16LE(2, packageSections(good).gpioCallbacks);
	rejects(checked(duplicate), /duplicate|callback|cannot be shared/i);
	for (const change of [
		p => { p.functions[1].async = true; },
		p => { p.functions[1].captureCount = 1; },
		p => { p.callables.push({ fn: 1, arity: 0 }); },
		p => { p.application.gpios.push({ pin: 5, direction: 'input', initial: false, pull: 'none', onChange: 1, edge: 'rising', debounceMs: 0 }); },
	]) { const program = fixture(); change(program); rejects(program, /GPIO|callback|async|capture|shared/i); }
});

test('UVM40 native effects remain forbidden directly and transitively in reactive bindings', () => {
	for (const indirect of [false, true]) {
		const program = fixture();
		program.application.target = 'desktop'; program.application.chip = 'desktop';
		program.application.display = { driver: 'virtual', width: 64, height: 64, connection: null };
		program.widgets = [{ kind: 0, parent: 65535, text: 3, style: 4 }, { kind: 1, parent: 0, text: 3, style: 4 }];
		const native = { name: 6, registers: 1, instructions: [[OP.NATIVE_CALL, 0, 0, 0], [OP.RETURN, 0, 0, 0]] };
		if (indirect) {
			program.functions.push(native); program.callables.push({ fn: 3, arity: 0 });
			program.functions[2].instructions = [[OP.CALL, 0, 3, 0], [OP.RETURN, 0, 0, 0]];
		} else program.functions[2] = native;
		program.bindings = [{ widget: 1, fn: 2 }];
		rejects(guiFixture(program), /binding/i);
	}
});

test('UVM40 validates peripheral native import versions and argument windows', () => {
	let program = fixture(); program.nativeImports[0].version = 2; rejects(program, /native import/i);
	program = fixture(); program.nativeImports[0].name = 'uvm.peripheral.unknown'; rejects(program, /native import/i);
	program = fixture(); program.nativeImports[0].name = 'uvm.peripheral.handle'; rejects(program, /instruction|argument/i);
	program = fixture(); program.functions[1].instructions[0] = [OP.NATIVE_CALL, 0, 0, 1 << 16];
	rejects(program, /instruction|argument/i);
});
