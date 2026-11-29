// SilicTS UVM22 quadrature package validation. Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePackage, crc32, OP } from '../compiler/bytecode.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', `uvm-runtime${process.platform === 'win32' ? '.exe' : ''}`);
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'encoder-package-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });

const peripheral = (kind, pin, fields = {}) => ({ kind, pin, channel: 0, frequency: 0, resolution: 0,
	initialDuty: 0, filterNs: 0, attenuation: 0, ...fields });
const encoder = (a = 4, b = 5, fields = {}) => peripheral('encoder', a, { pinB: b, resolution: 4, filterNs: 1000, ...fields });
const generator = (a = 8, b = 9, fields = {}) => peripheral('encoder-generator', a, { pinB: b, frequency: 1000, ...fields });
const counter = (pin, channel = 0) => peripheral('pcnt', pin, { resolution: 1, channel });
const transmitter = (pin, channel = 0) => peripheral('rmt', pin, { frequency: 1000000, channel });
function fixture(peripherals = [encoder()]) {
	return {
		minimumVersion: 22, constants: ['startup', null], states: [],
		functions: [{ name: 0, registers: 1, instructions: [[OP.CONST, 0, 1, 0], [OP.RETURN, 0, 0, 0]] }],
		widgets: [], bindings: [], events: [], startup: 0,
		application: { target: 'uvm-esp32s3-reference', chip: 'esp32s3', revision: '1', buses: [],
			gpios: [], peripherals, uarts: [], display: null, touch: null },
		handlers: [], assets: [], imageRefs: [], propertyBindings: [], progress: [], dataCallbacks: [], callables: [], nativeImports: [],
	};
}
function inspect(program) {
	const binary = Buffer.isBuffer(program) ? program : encodePackage(program);
	assert.equal(binary.readUInt32LE(12), crc32(binary.subarray(16)), 'malformed input still has a valid checksum');
	const input = join(directory, `${sequence++}.uvm`); writeFileSync(input, binary);
	const result = spawnSync(runtime, [input, '--inspect'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 });
	assert.equal(result.error, undefined, result.error?.message);
	assert.doesNotMatch(result.stderr, /panicked at|stack backtrace/);
	return result;
}
function accepts(program) {
	const result = inspect(program);
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout);
}
function rejects(program, pattern = /invalid|unsupported|reserved|unavailable|duplicate|multiple|version|limit|truncated|end|trailing|pair|sync/i) {
	const result = inspect(program);
	assert.notEqual(result.status, 0, result.stdout);
	assert.match(result.stderr, pattern);
}
function checked(binary) {
	binary.writeUInt32LE(binary.length - 16, 8);
	binary.writeUInt32LE(crc32(binary.subarray(16)), 12);
	return binary;
}
function resourceOffset(binary, p) {
	const entry = Buffer.alloc(binary.readUInt16LE(4) >= 22 ? 24 : 22);
	entry.writeUInt8(['adc', 'ledc', 'pcnt', 'mcpwm', 'rmt', 'encoder', 'encoder-generator'].indexOf(p.kind));
	entry.writeUInt16LE(p.pin, 1); entry.writeUInt8(p.channel, 3); entry.writeUInt32LE(p.frequency, 4);
	entry.writeUInt8(p.resolution, 8); entry.writeDoubleLE(p.initialDuty, 9); entry.writeUInt32LE(p.filterNs, 17); entry.writeUInt8(p.attenuation, 21);
	if (entry.length === 24) entry.writeUInt16LE(p.pinB ?? 65535, 22);
	const offset = binary.indexOf(entry, 16);
	assert.ok(offset >= 16, 'encoded peripheral record is present');
	assert.equal(binary.lastIndexOf(entry), offset, 'record locator must be unambiguous');
	return offset;
}

test('UVMM requires matching version and ABI 22; legacy PCNT/RMT packages retain UVMC', () => {
	const good = encodePackage(fixture([encoder(), generator()]));
	assert.equal(good.toString('ascii', 0, 4), 'UVMM');
	assert.equal(good.readUInt16LE(4), 22); assert.equal(good.readUInt16LE(6), 22);
	accepts(good);
	for (const offset of [4, 6]) {
		const mismatch = Buffer.from(good); mismatch.writeUInt16LE(21, offset);
		rejects(mismatch, /version|ABI/i);
	}
	const downgraded = Buffer.from(good); downgraded.write('UVML'); downgraded.writeUInt16LE(21, 4); downgraded.writeUInt16LE(21, 6);
	rejects(downgraded);
	const old = fixture([counter(4), transmitter(8)]); old.minimumVersion = 12;
	const oldBinary = encodePackage(old);
	assert.equal(oldBinary.toString('ascii', 0, 4), 'UVMC');
	assert.equal(oldBinary.readUInt16LE(4), 12);
	accepts(oldBinary);
	// An older record cannot smuggle a decoder kind without its second pin.
	const forged = Buffer.from(oldBinary); const offset = resourceOffset(forged, old.application.peripherals[0]);
	forged[offset] = 5; forged[offset + 8] = 4;
	rejects(checked(forged), /configuration|kind/i);
});

test('UVM22 requires distinct present usable phase pins and forbids phase B on old resource kinds', () => {
	for (const record of [encoder(), generator()]) {
		accepts(fixture([record]));
		for (const pinB of [undefined, record.pin, 19, 20, 26, 64, 65534, 65535]) {
			rejects(fixture([{ ...record, pinB }]));
		}
		const binary = encodePackage(fixture([record]));
		const offset = resourceOffset(binary, record) + 22;
		const missing = Buffer.concat([binary.subarray(0, offset), binary.subarray(offset + 2)]);
		rejects(checked(missing));
	}
	for (const record of [counter(4), transmitter(8), peripheral('adc', 1, { resolution: 12 })]) {
		rejects(fixture([{ ...record, pinB: 5 }]), /configuration|kind/i);
	}
});

test('both encoder pins participate in GPIO, bus, and peripheral ownership checks', () => {
	for (const record of [encoder(), generator()]) {
		const gpio = fixture([record]); gpio.application.gpios = [{ pin: record.pinB, direction: 'input', initial: false, pull: 'none' }];
		rejects(gpio, /duplicate|multiple/i);
		const bus = fixture([record]); bus.application.buses = [{ kind: 'i2c', port: 0, pins: { sda: record.pinB, scl: 15 }, frequencyHz: 400000 }];
		rejects(bus, /duplicate|multiple/i);
		for (const resources of [[record, counter(record.pinB, 1)], [counter(record.pinB, 1), record]]) rejects(fixture(resources), /duplicate|multiple/i);
	}
	rejects(fixture([encoder(4, 5), encoder(8, 5, { channel: 1 })]), /duplicate|multiple/i);
	rejects(fixture([encoder(4, 5), generator(8, 5)]), /duplicate|multiple/i);
});

test('decoders share PCNT units and generators reserve an exclusive pair of RMT channels', () => {
	accepts(fixture([counter(1), encoder(4, 5, { channel: 1 }), generator(8, 9), transmitter(10, 2), transmitter(11, 3)]));
	accepts(fixture([transmitter(10), generator(8, 9, { channel: 1 }), transmitter(11, 3)]));
	for (const records of [
		[counter(1), encoder()], [encoder(), counter(1)],
		[generator(), transmitter(10)], [generator(), transmitter(10, 1)],
		[transmitter(10, 1), generator()], [generator(8, 9, { channel: 3 })],
		[generator(), generator(10, 11, { channel: 2 })],
		[encoder(4, 5, { channel: 4 })], [generator(), transmitter(10, 4)],
	]) rejects(fixture(records), /controller|channel|pair|sync|configuration/i);
});

test('encoder metadata bounds frequency, filtering, unused fields and kinds', () => {
	for (const record of [
		encoder(4, 5, { resolution: 1 }), encoder(4, 5, { frequency: 1 }), encoder(4, 5, { filterNs: 10001 }),
		encoder(4, 5, { attenuation: 1 }), encoder(4, 5, { initialDuty: 0.5 }),
		generator(8, 9, { frequency: 0 }), generator(8, 9, { frequency: 9 }), generator(8, 9, { frequency: 25001 }), generator(8, 9, { frequency: 1234 }),
		generator(8, 9, { resolution: 4 }), generator(8, 9, { filterNs: 1 }), generator(8, 9, { attenuation: 1 }), generator(8, 9, { initialDuty: NaN }),
	]) rejects(fixture([record]), /configuration|duty/i);
	const record = encoder(); const good = encodePackage(fixture([record]));
	const offset = resourceOffset(good, record);
	for (const kind of [7, 255]) { const bad = Buffer.from(good); bad[offset] = kind; rejects(checked(bad), /configuration|kind/i); }
	const tooMany = Buffer.from(good); tooMany.writeUInt16LE(33, offset - 2);
	rejects(checked(tooMany), /peripheral|many|limit/i);
	rejects(checked(Buffer.concat([good, Buffer.from([0])])), /trailing/i);
});

test('encoder native operations require UVM22 and the declared native ABI version', () => {
	for (const name of ['uvm.encoder.generate', 'uvm.encoder.start', 'uvm.encoder.stop']) {
		for (const minimumVersion of [12, 21]) {
			const old = fixture([]); old.minimumVersion = minimumVersion; old.nativeImports = [{ name, version: 1 }];
			rejects(old, /require UVM22/i);
		}
		const good = fixture([generator()]); good.nativeImports = [{ name, version: 1 }]; accepts(good);
		good.nativeImports[0].version = 2; rejects(good, /native import/i);
	}
	const unknown = fixture([]); unknown.nativeImports = [{ name: 'uvm.encoder.unknown', version: 1 }]; rejects(unknown, /native import/i);
});
