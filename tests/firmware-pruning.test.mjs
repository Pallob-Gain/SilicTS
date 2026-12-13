// SilicTS reachable firmware inputs. Project license not selected.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const fixture = readFileSync(new URL('./fixtures/firmware-pruning.ts', import.meta.url), 'utf8');
const inheritance = readFileSync(new URL('./fixtures/firmware-inheritance.ts', import.meta.url), 'utf8');
const receivers = readFileSync(new URL('./fixtures/firmware-exact-receivers.ts', import.meta.url), 'utf8');
const mixed = readFileSync(new URL('./fixtures/firmware-mixed.ts', import.meta.url), 'utf8');
const artifact = (text, options = {}) => compileSourceArtifact(text, {
	fileName: 'prune.ts', packageVersion: 38, target: 'ES3C28P', ...options,
});
function checkBytes(bytes, label, source = fixture) {
	for (const marker of source.match(/SILICTS_\w+/g)) {
		assert.equal(bytes.includes(marker), marker.includes('_ALIVE_'), label + ' ' + marker);
	}
}

test('constant pruning removes replaced implicit returns even with every function live', () => {
	const source = `
		function identity(value:string) { return value; }
		const values = [identity('hello')];
	`;
	const result = artifact(source);
	const control = artifact(source, { prune: false });
	assert.deepEqual(result.sourceMap.functions, control.sourceMap.functions);
	assert.ok(result.binary.readUInt16LE(16) < control.binary.readUInt16LE(16));
	assert.ok(result.binary.length < control.binary.length);
});

test('private key arguments retain only the reachable inherited and overridden methods', () => {
	const source = `
		class Base {
			read() { return 'SILICTS_ALIVE_READ'; }
			idle() { return 'SILICTS_UNUSED_IDLE'; }
			reset() { return 'SILICTS_UNUSED_RESET'; }
		}
		class Meter extends Base {
			override reset() { return 'SILICTS_ALIVE_RESET'; }
			unused() { return 'SILICTS_UNUSED_DERIVED'; }
		}
		function invoke(device:Meter, name:'read'|'reset'|'idle') { return device[name](); }
		function send(device:Meter, key:'read'|'reset'|'idle') {
			const alias = key;
			return invoke(device, alias);
		}
		const meter = new Meter();
		console.log(send(meter,'read'), send(meter,'reset'));
	`;
	const pruned = artifact(source).binary;
	checkBytes(pruned, 'closed inputs', source);
	const control = artifact(source, {prune:false}).binary;
	assert.ok(control.includes('SILICTS_UNUSED_DERIVED'));
	assert.ok(pruned.length < control.length);
	// An escaped selector or assignment adds another possible runtime key.
	for (const open of [
		source + "const table = {send}; console.log(table.send(meter, 'idle'));",
		source.replace('const alias = key;', "key = 'idle'; const alias = key;"),
		source.replace('const alias = key;', "const alias = key === 'read' ? 'idle' : key;"),
	]) assert.ok(artifact(open).binary.includes('SILICTS_UNUSED_IDLE'));
});

test('two live class methods retain their data and prune dead methods, tables and callback chains', () => {
	const current = artifact(fixture);
	const names = current.sourceMap.functions.map(f => f.name).join(' ');
	assert.match(names, /Meter_name/);
	assert.match(names, /Meter_read/);
	assert.doesNotMatch(names, /Unused|deadChain|deadHelper|callback/);
	checkBytes(current.binary, 'package');
	const control = artifact(fixture, { prune: false });
	assert.ok(control.binary.includes('SILICTS_ARRAY_UNUSED_5053AA'));
	assert.ok(control.binary.includes('SILICTS_CALLBACK_UNUSED_CA103F'));
	assert.ok(control.binary.includes('SILICTS_METHOD_UNUSED_C014EA'));
	assert.ok(current.binary.length < control.binary.length);
});

test('module pruning follows re-exports, named values, callbacks and shorthand captures', () => {
	const { binary } = artifact(`
		import * as ns from './bridge';
		import { handler } from './bridge';
		const listeners = {handler};
		console.log(ns.live[0], listeners.handler());
	`, { files: {
		'bridge.ts': "export { live, handler } from './source';",
		'source.ts': `
			export const live = ['ARRAY_RETAINED'];
			const dead = ['DEAD_PAYLOAD'];
			export const unused = () => dead[0];
			const backing = ['OBSERVED_CAPTURE'];
			function helper() { return backing[0]; }
			export const handler = () => helper();`,
	} });
	for (const value of ['ARRAY_RETAINED', 'OBSERVED_CAPTURE']) assert.ok(binary.includes(value), value);
	assert.ok(!binary.includes('DEAD_PAYLOAD'));
});

test('unused bindings preserve initializer effects, getter reads and dynamic class calls', async t => {
	await compareTyped(t, `
		class Base {}
		const choose = () => Base;
		class Derived extends choose() {}
		console.log(new Derived() instanceof Base);
		function mark() { console.log('effect'); return 4; }
		const values = [mark()];
		class Reader {
			get value(){ console.log('getter'); return 2; }
			a(){ return 'A'; }
			b(){ return 'B'; }
		}
		const instance = new Reader();
		const ignored = instance.value;
		function invoke(key:'a'|'b') { return instance[key](); }
		console.log(invoke('a'), invoke('b'));
	`, ['true', 'effect', 'getter', 'A B'], () => {});
});

test('classes used only in dead closures and hidden namespace entries have no emitted bodies', () => {
	const { sourceMap, binary } = artifact(`
		class DeadOnly {}
		const never = () => new DeadOnly();
		const payload = ['UNUSED_NAMESPACE_DATA'];
		function hidden() { return payload[0]; }
		const readings = ['USED_NAMESPACE_DATA'];
		function live() { return readings[0]; }
		const api = { live, hidden };
		console.log(api.live());
	`);
	assert.deepEqual(sourceMap.functions.map(f => f.name), ['startup', 'live']);
	assert.ok(!binary.includes('UNUSED_NAMESPACE_DATA'));
	assert.ok(binary.includes('USED_NAMESPACE_DATA'));
});

test('base references retain the selected overrides, super and getter without the hidden base body', async t => {
	const current = artifact(inheritance);
	const names = current.sourceMap.functions.map(f => f.name).join(' ');
	assert.match(names, /SensorBase_label/);
	assert.match(names, /Temperature_read/);
	assert.match(names, /Pressure_read/);
	assert.doesNotMatch(names, /SensorBase_read|deadBase|deadGetter|deadDerived|UnusedLeaf|Pressure_unused|Catalogue_constructor|Listing_constructor|StagedChannel_constructor|Temperature_constructor|Pressure_constructor/);
	checkBytes(current.binary, 'inheritance package', inheritance);
	const control = artifact(inheritance, { prune: false });
	for (const marker of inheritance.match(/SILICTS_\w+/g))
		assert.ok(control.binary.includes(marker), marker);
	await compareTyped(t, inheritance, [
		'SILICTS_BASE_FIELD_ALIVE_D83A6ASILICTS_SUPER_ALIVE_694BF2 SILICTS_OVERRIDE_ALIVE_946CD2',
		'SILICTS_BASE_FIELD_ALIVE_D83A6A SILICTS_SECOND_ALIVE_E97126',
		'SILICTS_STATIC_SUPER_ALIVE_39CA22',
		'SILICTS_CHILD_STATIC_ALIVE_23CD16 SILICTS_CHILD_FIELD_ALIVE_C48E61',
	], () => {});
});

test('two live siblings retain separate inherited accessor and super targets', async t => {
	const current = artifact(receivers);
	const names = current.sourceMap.functions.map(f => f.name).join(' ');
	assert.match(names, /SourceChannel_read/);
	assert.match(names, /SinkChannel_write/);
	assert.match(names, /SinkChannel_send/);
	assert.doesNotMatch(names, /SourceChannel_write|SinkChannel_read|\bChannel_(read|write)/);
	checkBytes(current.binary, 'receiver package', receivers);
	const control = artifact(receivers, { prune: false });
	for (const marker of receivers.match(/SILICTS_\w+/g))
		assert.ok(control.binary.includes(marker), marker);
	await compareTyped(t, receivers, [
		'SILICTS_INIT_ALIVE_24DA60',
		'SILICTS_SINK_ALIVE_750CF5 SILICTS_SOURCE_ALIVE_0859DE',
	], () => {});
});

test('static inheritance keeps the class brand without generating callable constructors', async t => {
	const source = `
		class StaticBase {
			constructor() { console.log('SILICTS_DEAD_CONSTRUCTOR'); }
			static label() { return 'ready'; }
		}
		class StaticDerived extends StaticBase {
			static status() { return super.label(); }
		}
		class ActiveBase {
			constructor() { console.log('base initialized'); }
		}
		class Active extends ActiveBase {}
		const active = new Active();
		console.log(StaticDerived.status(), typeof StaticBase, typeof StaticDerived);
		console.log(active instanceof ActiveBase, active instanceof StaticDerived);
	`;
	const current = artifact(source);
	const names = current.sourceMap.functions.map(f => f.name).join(' ');
	assert.doesNotMatch(names, /Static(Base|Derived)_constructor/);
	assert.match(names, /ActiveBase_constructor/);
	assert.doesNotMatch(names, /Active_constructor/);
	assert.match(artifact(source, { prune: false }).sourceMap.functions.map(f => f.name).join(' '), /Active_constructor/);
	assert.ok(!current.binary.includes('SILICTS_DEAD_CONSTRUCTOR'));
	assert.ok(artifact(source, { prune: false }).binary.includes('SILICTS_DEAD_CONSTRUCTOR'));
	await compareTyped(t, source, ['base initialized', 'ready function function', 'true false'], () => {});
});

test('forwarded initializers keep receiver identity, arguments, super methods, exceptions and real child setup', async t => {
	const source = `
		let calls = 0;
		class Origin {
			constructor(public id: number, public label: string = 'default') {
				calls++;
				if (id === 0) throw new Error('rejected');
			}
			describe() { return this.label; }
		}
		class Middle extends Origin {
			override describe() { return super.describe() + '-middle'; }
		}
		class Leaf extends Middle {}
		class Child extends Leaf {
			check = 1;
		}
		class Explicit extends Leaf {
			constructor() { super(7); console.log('explicit'); }
		}
		const leaf = new Leaf(3);
		console.log(leaf instanceof Origin, leaf instanceof Middle, leaf instanceof Leaf, leaf.describe(), leaf.id);
		const child = new Child(5, 'yes');
		console.log(child instanceof Leaf, child.describe(), child.id + child.check);
		try { new Leaf(0); } catch (e) { console.log(e.message); }
		const last = new Explicit();
		console.log(last.id, calls);
	`;
	const names = artifact(source).sourceMap.functions.map(f => f.name).join(' ');
	assert.match(names, /Origin_constructor/);
	assert.match(names, /Child_constructor/);
	assert.match(names, /Explicit_constructor/);
	assert.doesNotMatch(names, /Middle_constructor|Leaf_constructor/);
	await compareTyped(t, source, [
		'true true true default-middle 3', 'true yes-middle 6', 'rejected', 'explicit', '7 4',
	], () => {});
});

test('disabled build flags remove inherited calls, data and helper chains without erasing live effects', async t => {
	const source = `
		const trace = false;
		const details = ['DISABLED_TABLE_PAYLOAD'];
		function dump() { return details[0]; }
		class Parent {
			report() { return 'DISABLED_PARENT_METHOD' + dump(); }
			keep() { return 'kept'; }
		}
		class Device extends Parent {
			override report() { return super.report() + 'DISABLED_DERIVED_METHOD'; }
			start() {
				if (false) console.log(this.report());
				return this.keep();
			}
		}
		const device = new Device();
		if (trace) console.log(device.report());
		if (!trace) console.log(device.start()); else console.log('DISABLED_ALTERNATIVE');
		let checks = 0;
		function active() { checks++; return false; }
		if (active()) console.log('observable');
		console.log(checks);
	`;
	const pruned = artifact(source);
	const control = artifact(source, { prune: false });
	for (const marker of source.match(/DISABLED_\w+/g)) {
		assert.ok(control.binary.includes(marker), marker);
		assert.ok(!pruned.binary.includes(marker), marker);
	}
	assert.ok(pruned.binary.includes('observable'));
	assert.doesNotMatch(pruned.sourceMap.functions.map(f => f.name).join(' '), /_report|dump/);
	await compareTyped(t, source, ['kept', '1'], () => {});
});

test('a captured flag, mutable binding or shadowed parameter is not a build-time switch', () => {
	const { binary } = artifact(`
		const flag = false;
		function read() { if (flag) return 'CAPTURED_VALUE'; return 'default'; }
		function dynamic(flag: boolean) { if (flag) return 'PARAMETER_VALUE'; return read(); }
		let mutable = false;
		mutable = true;
		if (mutable) console.log('MUTABLE_VALUE');
		console.log(dynamic(true), dynamic(false));
	`);
	for (const text of ['CAPTURED_VALUE', 'PARAMETER_VALUE', 'MUTABLE_VALUE']) assert.ok(binary.includes(text), text);
});

test('mixed SDK pruning retains GPIO and the live override without dormant driver dependencies', () => {
	const current = artifact(mixed);
	const names = current.sourceMap.functions.map(f => f.name);
	assert.ok(names.some(name => name.startsWith('Instrument_label_')));
	assert.ok(names.some(name => name.startsWith('Input_read_')));
	assert.doesNotMatch(names.join(' '), /Instrument_read|Digital_read|Inactive|_diagnostics|unusedServices/);
	checkBytes(current.binary, 'mixed package', mixed);
	const control = artifact(mixed, { prune: false });
	for (const marker of mixed.match(/SILICTS_\w+/g))
		assert.ok(control.binary.includes(marker), marker);
	for (const name of ['unusedServices', 'open', 'info', 'readdir']) {
		assert.ok(control.sourceMap.functions.some(fn => fn.name === name), name);
		assert.ok(!names.includes(name), name);
	}
	assert.ok(control.binary.includes('uvm.display.brightness.set'));
	assert.ok(!current.binary.includes('uvm.display.brightness.set'));
});

function checkMixedFeatures(directory) {
	const image = JSON.parse(readFileSync(join(directory, 'firmware.json'), 'utf8'));
	assert.equal(image.target, 'ES3C28P');
	assert.deepEqual(image.hardware.gpios.map(gpio => gpio.pin), [2]);
	assert.equal(image.ioSelection.gpio, true);
	for (const kind of ['uart', 'spi', 'i2c', 'shared']) assert.equal(image.ioSelection[kind], false, kind);
	for (const kind of ['gui', 'audio', 'network', 'filesystem']) assert.equal(image.features[kind], false, kind);
	for (const kind of ['displayDriver', 'touchDriver', 'audioDriver']) assert.equal(image.features[kind], null, kind);
	assert.deepEqual(image.features.networkApis, []);
	assert.deepEqual(image.features.filesystemDrivers, []);
	assert.deepEqual(image.driverPackages, []);
	assert.deepEqual(image.storage, []);
}

// After building each fixture, use its directory to check the actual linked
// outputs. A positive marker guards against scanning a stale or unrelated file.
for (const [label, source, directory] of [
	['class', fixture, process.env.SILICTS_PRUNING_FIRMWARE],
	['inheritance', inheritance, process.env.SILICTS_INHERITANCE_FIRMWARE],
	['sibling override', receivers, process.env.SILICTS_RECEIVERS_FIRMWARE],
	['mixed SDK', mixed, process.env.SILICTS_MIXED_FIRMWARE],
]) {
	if (!directory) continue;
	test('unused ' + label + ' data is absent from linked ESP32 firmware', () => {
		for (const name of ['application.uvm', 'firmware.elf', 'firmware.bin']) {
			checkBytes(readFileSync(join(directory, name)), name, source);
		}
		if (source === mixed) checkMixedFeatures(directory);
		const ir = readFileSync(join(directory, 'application.ll'), 'utf8');
		assert.equal((ir.match(/^define i32 @uvm_aot_fn_/gm) ?? []).length,
			artifact(source).sourceMap.functions.length);
	});
}
