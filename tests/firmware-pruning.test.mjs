// SilicTS reachable firmware inputs. Project license not selected.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';
import { firmwareFeatures, firmwareCycleCollector, firmwareFixedSections, firmwareFixedSectionFeatures, firmwareFixedValueFeatures, firmwareMachineLibm, validateFirmwareMachineLibm, firmwareIoSelection, firmwareNetworkSelection, firmwareNetworkSdkconfigOverlays, firmwareOwnerJobs, firmwareOwnerTurn, firmwareOwnerTurnFeatures, validateFirmwareFixedSections, validateFirmwareFixedValueSymbols, validateFirmwareManifestRecords, validateFirmwareNativeLibraryNeeds, validateFirmwareOwnerTurn } from '../tools/firmware-features.mjs';
import { firmwareWidgets, firmwareWidgetHeader, validateFirmwareWidgets, validateFirmwareWidgetSymbols } from '../tools/firmware-widgets.mjs';
import { validateFirmwareNetworkSelection } from '../tools/firmware-network-policy.mjs';
import { firmwareSelectableFontFaces, validateFirmwareFontSelection } from '../tools/firmware-font-policy.mjs';
import { prepareNativeBuild } from '../tools/libraries.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { projectLibraryIds } from '../compiler/libraries.mjs';

const fixture = readFileSync(new URL('./fixtures/firmware-pruning.ts', import.meta.url), 'utf8');
const inheritance = readFileSync(new URL('./fixtures/firmware-inheritance.ts', import.meta.url), 'utf8');
const receivers = readFileSync(new URL('./fixtures/firmware-exact-receivers.ts', import.meta.url), 'utf8');
const mixed = readFileSync(new URL('./fixtures/firmware-mixed.ts', import.meta.url), 'utf8');
const artifact = (text, options = {}) => compileSourceArtifact(text, {
	fileName: 'prune.ts', target: 'ES3C28P', ...options,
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
			constructor(public id: int, public label: string = 'default') {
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

// Paired owner-turn fixtures: the same build path selects each gate from the
// verified description, and its linked control keeps the code.
const ownerTurnFixtures = {
	idle: ["console.log('SILICTS_ALIVE_IDLE');", 'idle.ts'],
	gui: [`import {View,Text,Button,state,render} from '@silicts/ui';
		import {createDisplay} from '@silicts/display';
		const display=createDisplay();render(App,{display});
		function App(){const count=state(0);return <View><Text>{count.value}</Text>
			<Button onClick={()=>count.value++}>Tap</Button></View>;}`, 'gui.tsx'],
	storage: ["import {mount} from '@silicts/fs'; await mount('flash'); console.log('mounted');", 'storage.ts'],
};
function describePackage(binary) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	const target = process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target');
	const name = `uvm-aot${process.platform === 'win32' ? '.exe' : ''}`;
	// The most recently built profile matches the current sources.
	const emitter = ['debug', 'release'].map(profile => join(target, profile, name)).filter(existsSync)
		.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
	assert.ok(emitter, 'build uvm-aot (cargo build -p uvm-aot) before describing fixtures');
	const scratch = mkdtempSync(join(root, 'out', 'owner-turn-'));
	try {
		const input = join(scratch, 'application.uvm');
		writeFileSync(input, binary);
		const result = spawnSync(emitter, [input, '--describe'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	} finally { rmSync(scratch, { recursive: true, force: true }); }
}

test('owner-turn gates follow paired fixtures of the verified description', () => {
	const lowering = { aotAbiVersion: 10, legacyLowering: false };
	const turns = Object.fromEntries(Object.entries(ownerTurnFixtures).map(([key, [source, fileName]]) =>
		[key, describePackage(artifact(source, { fileName }).binary).ownerTurn]));
	assert.deepEqual(turns.idle, { version: 1, bindings: 0, events: 0, asyncImports: 0 });
	assert.ok(turns.gui.bindings > 0 && turns.gui.events > 0 && turns.gui.asyncImports === 0, JSON.stringify(turns.gui));
	assert.ok(turns.storage.asyncImports > 0 && turns.storage.bindings === 0 && turns.storage.events === 0, JSON.stringify(turns.storage));
	const features = key => firmwareOwnerTurnFeatures(firmwareOwnerTurn(lowering, { ownerTurn: turns[key] }, [], false));
	assert.deepEqual(features('idle'), ['fixed-no-native-async', 'fixed-no-bindings', 'fixed-no-events', 'fixed-no-instruction-count']);
	assert.deepEqual(features('gui'), ['fixed-no-native-async', 'fixed-no-instruction-count']);
	assert.deepEqual(features('storage'), ['fixed-no-bindings', 'fixed-no-events', 'fixed-no-instruction-count']);
	// A console reader (test mode, profiling) keeps the instruction count.
	assert.ok(firmwareOwnerTurn(lowering, { ownerTurn: turns.idle }, [], true).instructionCount);
});

// Paired section fixtures: a headless image omits every section reader, a
// GUI image keeps its widget, font, touch and display readers, and mounting
// storage keeps the drive reader. Linked evidence is the reader's own name.
const sectionReaders = {
	assets: '<uvm_runtime::assets::Assets>::read::<false>',
	resources: '<uvm_runtime::resources::Resource>::read_table::<false>',
	storage: 'uvm_runtime::storage_config::read',
	fonts: '<uvm_runtime::fonts::Fonts>::read::<false>',
	'audio-config': '<uvm_runtime::audio::Config>::read',
	peripherals: 'uvm_runtime::peripherals::read',
	'widget-records': 'uvm_runtime::widgets::validate_tree',
	touch: '<uvm_runtime::hardware::Hardware>::read_touch',
	'display-orientation': '<uvm_runtime::hardware::Hardware>::read_display_orientation',
};

test('fixed section readers follow paired fixtures of the verified description', () => {
	const lowering = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	const all = Object.keys(sectionReaders);
	const expected = {
		idle: all,
		gui: all.filter(name => !['fonts', 'widget-records', 'display-orientation'].includes(name)),
		storage: all.filter(name => name !== 'storage'),
	};
	for (const [key, [source, fileName]] of Object.entries(ownerTurnFixtures)) {
		const description = describePackage(artifact(source, { fileName }).binary);
		const sections = firmwareFixedSections(lowering, description);
		assert.deepEqual(sections, { version: 1, omitted: expected[key] }, key);
		assert.deepEqual(firmwareFixedSectionFeatures(sections), expected[key].map(name => 'fixed-no-' + name), key);
		// The retained readers are the positive control.
		const manifest = { ...lowering, fixedSections: sections };
		const kept = all.filter(name => !sections.omitted.includes(name)).map(name => `42000000 T ${sectionReaders[name]}`).join('\n');
		assert.deepEqual(validateFirmwareFixedSections(manifest, description, kept), sections, key);
		for (const name of all) {
			const symbols = sections.omitted.includes(name) ? `${kept}\n42000100 T ${sectionReaders[name]}` : kept.replace(`T ${sectionReaders[name]}`, 'T other');
			assert.throws(() => validateFirmwareFixedSections(manifest, description, symbols), sections.omitted.includes(name) ? /Omitted/ : /Missing/, `${key} ${name}`);
		}
		// VM and legacy builds read every section.
		assert.deepEqual(firmwareFixedSections({ ...lowering, legacyLowering: true }, description).omitted, [], key);
		assert.throws(() => validateFirmwareFixedSections({ ...manifest, fixedSections: { version: 1, omitted: [] } }, description, kept), /disagree/, key);
	}
});

test('fixed resource rows require the linked reader and a flash metadata object', () => {
	const description = { fixedSections: {
		version: 1, assets: 0, imageReferences: 0, resources: 1, drives: 0, fontFaces: 0,
		peripherals: 0, interrupts: 0, widgets: 0, audio: false, touch: false, display: false,
	} };
	const lowering = { mode: 'aot', nativeDispatch: 'fast-only', aotAbiVersion: 10, legacyLowering: false, packageValidation: { version: 3 } };
	const fixedSections = firmwareFixedSections(lowering, description);
	const manifest = { ...lowering, fixedSections };
	const reader = '4205ab98 T <uvm_runtime::fixed_metadata::Linked>::resources';
	const marker = '3c173710 d uvm_esp32s3::application::FIXED_METADATA';
	const symbols = [reader, marker].join('\r\n');
	const object = '3c173710 l     O .flash.rodata\t000000c0 uvm_esp32s3::application::FIXED_METADATA';
	const parser = '42000100 T ' + sectionReaders.resources;
	const check = (linked, row = object) => validateFirmwareFixedSections(manifest, description, linked, () => row);
	assert.deepEqual(check(symbols), fixedSections);
	assert.throws(() => check(marker), /Missing linked resources/);
	assert.throws(() => check(reader), /FIXED_METADATA/);
	assert.throws(() => check(parser), /Unexpected dynamic/);
	assert.throws(() => check(symbols + '\n' + parser), /Unexpected dynamic/);
	assert.throws(() => check(symbols + '\n42000100 T ' + sectionReaders.assets), /Omitted assets/);
	for (const row of ['', object.replace('.flash.rodata', '.dram0.data'), object.replace('710', '714'),
		object.replace('c0', '00'), object + '_unrelated']) assert.throws(() => check(symbols, row), /FIXED_METADATA/);

	// Empty linked tables still check the serialized span. The parser stays absent.
	const empty = { fixedSections: { ...description.fixedSections, resources: 0 } };
	const none = { ...lowering, fixedSections: firmwareFixedSections(lowering, empty) };
	assert.deepEqual(validateFirmwareFixedSections(none, empty, symbols), none.fixedSections);
	assert.throws(() => validateFirmwareFixedSections(none, empty, parser), /Omitted resources/);

	const general = { ...manifest, legacyLowering: true, fixedSections: { version: 1, omitted: [] } };
	const all = Object.values(sectionReaders).map(name => '42000100 T ' + name).join('\n');
	const bad = { fixedSections: { ...description.fixedSections, resources: '1' } };
	assert.deepEqual(validateFirmwareFixedSections({ ...manifest, fixedSections: general.fixedSections }, bad, all), general.fixedSections);
	assert.deepEqual(validateFirmwareFixedSections(general, description, all), general.fixedSections);
	assert.throws(() => validateFirmwareFixedSections(general, description, all.replace(parser, symbols)), /Missing resources/);
});

// Paired font fixtures: the same screen without and with a bold style. Only
// the second can select the default bold face, so only it packages one.
test('font faces follow paired fixtures of the verified description', () => {
	const screen = style => [`import {View,Text,render} from '@silicts/ui';
		import {createDisplay} from '@silicts/display';
		const display=createDisplay();render(App,{display});
		function App(){return <View><Text${style}>Title</Text></View>;}`, 'fonts.tsx'];
	const selections = {};
	for (const [label, style, bold] of [['normal', '', false], ['bold', ' style={{fontWeight:"bold"}}', true]]) {
		const [source, fileName] = screen(style);
		const description = describePackage(artifact(source, { fileName }).binary);
		assert.deepEqual(description.fontSelection, { version: 1, bold }, label);
		assert.deepEqual(description.fontFamilies, [{ normal: 0, bold: bold ? 1 : 0 }], label);
		selections[label] = validateFirmwareFontSelection(description);
		assert.deepEqual(selections[label], { version: 1, bold, faces: bold ? 2 : 1 }, label);
		assert.deepEqual(firmwareSelectableFontFaces(description), bold ? [0, 1] : [0], label);
		// A table with a face no style can select must be rebuilt.
		const forged = { ...description, fonts: [...description.fonts, description.fonts[0]] };
		assert.throws(() => validateFirmwareFontSelection(forged), /no style can select/, label);
		assert.throws(() => validateFirmwareFontSelection({ ...description, fontSelection: undefined }), /rebuild/, label);
	}
	assert.equal(validateFirmwareFontSelection({ fonts: [] }), undefined);
});

test('collector selection distinguishes closed methods from prototypes and callbacks with back edges', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	for (const [source, expected] of [
		['const x={value:9,read(){return this.value;}}; console.log(x.read());', 'acyclic-descriptors-v1'],
		['const x={value:()=>2}; console.log(x.value());', 'acyclic-data-v1'],
		['const handlers=[()=>1,()=>2]; handlers.push(()=>3); console.log(handlers.length);', 'acyclic-data-v1'],
		['function cell(){let fn:()=>int=()=>1; fn=()=>2; return fn;} const f=cell(); console.log(f());', 'acyclic-data-v1'],
		['function ring(){let again=()=>1; again=()=>again(); return again;} console.log(typeof ring());', undefined],
		['class Meter{ constructor(public reading:int){} value(){return this.reading;} } const x=new Meter(4); console.log(x.value(),x instanceof Meter);', undefined],
	]) {
		const description = describePackage(artifact(source).binary);
		assert.equal(description.collectorProof?.kind, expected, source);
		assert.equal(firmwareCycleCollector(fixed, description, []), expected ? 'omitted-acyclic-v1' : 'retained', source);
	}
});

test('screen programs omit cycle collection only while every heap write stores a leaf', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	const screen = (setup, handler) => `import {render,Button,Text,View,state} from '@silicts/ui';
		import {createDisplay} from '@silicts/display';
		const display=createDisplay(); const label=state('ready');
		${setup}
		function App(){return <View><Text>{label.value}</Text><Button onClick={()=>{${handler}}}>Go</Button></View>;}
		render(App,{display});`;
	for (const [setup, handler, omitted] of [
		['let presses: int = 0;', 'presses++; label.value=`pressed ${presses}`;', true],
		// A captured list of numbers is a leaf even inside a dynamic cell.
		['const seen: int[] = [];', 'seen.push(seen.length); label.value=`${seen.length}`;', true],
		// A cell that can hold a closure over itself needs tracing.
		['let again = () => 1; again = () => again();', 'label.value=typeof again;', false],
		// Object identities stored in an older list can form a ring.
		['interface Node { next: Node[] } const ring: Node[] = [];', 'const node: Node = { next: ring }; ring.push(node); label.value=`${ring.length}`;', false],
	]) {
		const description = describePackage(artifact(screen(setup, handler), { fileName: 'screen.tsx' }).binary);
		assert.equal(description.collectorProof?.screen, omitted ? true : undefined, setup);
		assert.equal(firmwareCycleCollector(fixed, description, []), omitted ? 'omitted-acyclic-v1' : 'retained', setup);
		// A proof that never considered the screen is not evidence for it.
		if (omitted) assert.equal(firmwareCycleCollector(fixed, { ...description,
			collectorProof: { ...description.collectorProof, screen: undefined } }, []), 'retained');
	}
});

test('timer programs omit cycle collection unless a callback can reach itself', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	for (const [source, omitted] of [
		["let ticks: int = 0; const id = setInterval(() => { ticks++; if (ticks === 3) clearInterval(id); }, 10);", true],
		["const seen: int[] = []; setTimeout(() => { seen.push(1); }, 1); setTimeout(() => { console.log(seen.length); }, 2);", true],
		["function blink(delay: int): void { let on = false; setInterval(() => { on = !on; console.log(on); }, delay); } blink(5); blink(9);", true],
		["requestAnimationFrame(time => console.log(time));", true],
		// The cell holds a closure over the same cell.
		["let runs: int = 0; function later(): void { if (++runs < 3) setTimeout(later, 1); } later();", false],
		["let step = (): void => {}; step = () => { setTimeout(step, 5); }; step();", false],
		["const queue: (() => void)[] = []; queue.push(() => { queue.pop(); }); setTimeout(() => { queue[0]?.(); }, 1);", false],
		// The completion of an async callback is a promise.
		["let runs: int = 0; setInterval(async () => { runs++; await null; }, 10);", false],
	]) {
		const description = describePackage(artifact(source).binary);
		assert.equal(description.ownerJobs.timers, true, source);
		assert.equal(description.collectorProof?.timers, omitted ? true : undefined, source);
		assert.equal(firmwareCycleCollector(fixed, description, []), omitted ? 'omitted-acyclic-v1' : 'retained', source);
		// A proof that never considered the timer table is not evidence for it.
		if (omitted) assert.equal(firmwareCycleCollector(fixed, { ...description,
			collectorProof: { ...description.collectorProof, timers: undefined } }, []), 'retained');
	}
});

test('fixed string gates follow the selectors in live helpers and omit unused transformations', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	const controls = ['lowercase', 'uppercase', 'split', 'replace'];
	for (const [expression, expected] of [
		['input.slice(0, 2)', []],
		['input.toLowerCase()', ['lowercase']],
		["input.toUpperCase().split('B')[0]", ['uppercase', 'split']],
		["input.replace('a', 'A')", ['replace']],
	]) {
		const source = "function unused(input: string) { return input.toLowerCase().toUpperCase(); }\n" +
			'function live(input: string) { return ' + expression + "; }\nconsole.log(live('aBb'));";
		const description = describePackage(artifact(source).binary);
		const flags = firmwareFixedValueFeatures(fixed, description.valueOperations, description.languageFeatures);
		assert.deepEqual(controls.filter(name => !flags.includes('fixed-no-string-' + name)), expected, expression);
		const linked = expected.map(name => '42000000 t uvm_runtime::values::string_' + name).join('\n');
		assert.doesNotThrow(() => validateFirmwareFixedValueSymbols(fixed, description, linked), expression);
	}
});

// Paired math fixtures: each selector group links its own out-of-line arm.
test('math groups follow paired fixtures of the verified description', () => {
	const lowering = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	const math = source => {
		const description = describePackage(artifact(`const n = Number('2.5'); console.log(${source});`).binary);
		return [description, firmwareFixedValueFeatures(lowering, description.valueOperations, description.languageFeatures).filter(name => name.startsWith('fixed-no-math'))];
	};
	const groups = ['rounding', 'sqrt', 'trig', 'tan', 'log', 'exp', 'parse-int', 'parse-float'];
	// Imported packages can still request individual VM selectors.
	for (const [i, op] of [97, 103, 105, 107, 108, 109, 114, 115].entries()) {
		const flags = firmwareFixedValueFeatures(lowering, [op], []).filter(name => name.startsWith('fixed-no-math'));
		assert.deepEqual(flags, groups.filter((_, index) => index !== i).map(name => 'fixed-no-math-' + name));
	}
	const [none, noneFeatures] = math('n');
	assert.deepEqual(noneFeatures, ['fixed-no-math']);
	for (const [label, source, used] of [
		['abs', 'Math.abs(n)', null], ['floor', 'Math.floor(n)', null], ['sqrt', 'Math.sqrt(n)', null],
		['trig', 'Math.sin(n) + Math.cos(n)', null], ['log', 'Math.log(n) + Math.exp(n)', null],
		['clz32', 'Math.clz32(u32(n))', []],
		['parse', "parseInt('7', 10) + parseFloat('1.5')", ['parse-int', 'parse-float']],
	]) {
		const [description, features] = math(source);
		// Machine arithmetic, including native libm calls, uses no Value dispatcher.
		if (used === null) {
			assert.deepEqual(features, ['fixed-no-math'], label);
			assert.throws(() => validateFirmwareFixedValueSymbols(lowering, description,
				'42000000 t uvm_runtime::values::math'), /Unused fixed value helper/, label);
			continue;
		}
		assert.deepEqual(features, groups.filter(name => !used.includes(name)).map(name => 'fixed-no-math-' + name), label);
		const linked = ['math', ...used.map(name => 'math_' + name.replace('-', '_'))].map(name => `42000000 t uvm_runtime::values::${name}`).join('\n');
		const manifest = { ...lowering };
		assert.doesNotThrow(() => validateFirmwareFixedValueSymbols(manifest, description, linked), label);
		assert.throws(() => validateFirmwareFixedValueSymbols(manifest, none, linked), /Unused fixed value helper/, label);
	}
});

test('machine libm groups follow verified primitive selectors at each width, including cold callees', () => {
	const lowering = { mode: 'aot', nativeDispatch: 'fast-only', aotAbiVersion: 10, legacyLowering: false };
	const groups = ['trig', 'exp', 'log', 'pow'];
	const flags = ['f32', 'f64'].flatMap(width => groups.map(group => 'fixed-no-machine-' + group + '-' + width));
	const describe = source => describePackage(artifact(source).binary);
	const plain = describe("const n=Number('2.5'); console.log(Math.round(n), Math.ceil(f32(n)), Math.sqrt(n));");
	assert.deepEqual(plain.machineLibm, { version: 1, f32: 0, f64: 0 });
	assert.deepEqual(firmwareMachineLibm(lowering, plain.machineLibm).omitted, flags);
	const mixed = describe(`
		function cold(x:f32,y:f64) {
			if (x > 0) console.log(Math.sin(x), Math.cos(x), Math.tan(x), Math.log(x));
			if (y < 0) console.log(Math.exp(y), Math.pow(y,y));
		}
		const n = Number('2.5');
		cold(f32(n),f64(n));
	`);
	// The second operand of pow occupies c's high word and is not a selector.
	assert.deepEqual(mixed.machineLibm, { version: 1, f32: 0x27, f64: 0x50 });
	const plan = firmwareMachineLibm(lowering, mixed.machineLibm);
	assert.deepEqual(plan.omitted, [flags[1], flags[3], flags[4], flags[6]]);
	const manifest = { ...lowering, machineLibm: plan };
	const symbols = '42000000 T uvm_machine_cos_f32\n42000100 T uvm_machine_pow_f64\n42000200 T sin\n';
	assert.doesNotThrow(() => validateFirmwareMachineLibm(manifest, mixed, symbols));
	assert.throws(() => validateFirmwareMachineLibm(manifest, mixed, symbols + '42000300 t uvm_machine_tan_f64'), /Excluded machine/);
	assert.throws(() => validateFirmwareMachineLibm(manifest, plain, symbols), /selection disagrees/);
	assert.throws(() => validateFirmwareMachineLibm({ ...manifest, machineLibm: { ...plan, omitted: [] } }, mixed, symbols), /selection disagrees/);
	assert.throws(() => validateFirmwareMachineLibm(lowering, mixed, symbols), /selection disagrees/);
	assert.doesNotThrow(() => validateFirmwareMachineLibm({ mode: 'vm' }, mixed, symbols));
	assert.equal(firmwareMachineLibm(undefined, mixed.machineLibm), undefined);
	assert.equal(firmwareMachineLibm({ ...lowering, legacyLowering: true }, mixed.machineLibm), undefined);
	for (const proof of [undefined, {}, { version: 2, f32: 0, f64: 0 }, { version: 1, f32: 0 },
		{ version: 1, f32: 0, f64: 8 }, { version: 1, f32: 0x100000000, f64: 0 }])
		assert.equal(firmwareMachineLibm(lowering, proof), undefined);
	for (const [index, group] of ['trig', 'trig', 'trig', null, 'exp', 'log', 'pow'].entries()) {
		if (!group) continue;
		for (const width of ['f32', 'f64']) {
			const proof = { version: 1, f32: 0, f64: 0, [width]: 1 << index };
			assert.deepEqual(firmwareMachineLibm(lowering, proof).omitted,
				flags.filter(flag => flag !== 'fixed-no-machine-' + group + '-' + width));
		}
	}
});

// Paired GUI fixtures: Progress bars, rings, Sliders and Gauges select exactly
// their LVGL widgets, and only native controls select the renderer's decoder.
const guiFixture = body => [`import {View,Text,Progress,Slider,state,render} from '@silicts/ui';
	import {Gauge} from '@silicts/widgets';
	import {createDisplay} from '@silicts/display';
	const display=createDisplay();render(App,{display});
	function App(){const level=state(40);return <View><Text>{level.value}</Text>${body}</View>;}`, 'gui.tsx'];
const guiSelectionFixtures = {
	text: [guiFixture(''), [], false],
	bar: [guiFixture('<Progress value={level.value} />'), ['bar'], false],
	ring: [guiFixture('<Progress value={level.value} variant="ring" />'), ['arc'], false],
	slider: [guiFixture('<Slider value={level.value} onChange={value=>level.value=value} />'), ['bar', 'slider'], false],
	gauge: [guiFixture('<Gauge value={level.value} label="Level" />'), ['arc'], true],
};

test('arc, bar, slider and the native control decoder follow paired GUI fixtures', () => {
	for (const [label, [[source, fileName], optional, nativeControls]] of Object.entries(guiSelectionFixtures)) {
		const description = describePackage(artifact(source, { fileName }).binary);
		const progress = description.widgets.filter(widget => widget.kind === 'Progress');
		if (label === 'bar' || label === 'ring') assert.deepEqual(progress.map(widget => widget.variant), [label], label);
		const plan = firmwareWidgets(description);
		assert.equal(plan.version, 2, label);
		assert.deepEqual(plan.components, ['button', 'image', 'label', ...optional].sort(), label);
		assert.equal(plan.nativeControls, nativeControls, label);
		const header = firmwareWidgetHeader(plan);
		for (const component of ['arc', 'bar', 'slider'])
			assert.match(header, new RegExp(`#define UVM_LVGL_USE_${component.toUpperCase()} ${Number(optional.includes(component))}\\n`), label);
		// Linked evidence: the selected constructors and nothing else.
		const linked = ['lv_draw_sw_blend_image_to_rgb565', 'lv_flex_init', ...optional.map(name => `lv_${name}_create`),
			...(nativeControls ? ['<uvm_lvgl::records::ControlConfig>::decode', 'uvm_lvgl::controls::validate', '<uvm_lvgl::controls::Data>::new'] : [])];
		const symbols = linked.map(name => `42000000 T ${name}`).join('\n');
		assert.deepEqual(validateFirmwareWidgetSymbols(symbols, plan).selected, optional, label);
		for (const extra of ['lv_arc_create', 'lv_bar_create', 'lv_slider_create', 'lv_grid_init', 'lv_label_set_text_fmt'].filter(name => !linked.includes(name)))
			assert.throws(() => validateFirmwareWidgetSymbols(`${symbols}\n42000000 T ${extra}`, plan), /unused LVGL/, `${label} ${extra}`);
		assert.throws(() => validateFirmwareWidgetSymbols(`${symbols}\n42000000 T ${nativeControls ? 'lv_draw_sw_blend_color_to_al88' : 'uvm_lvgl::controls::validate'}`, plan), /unused/, label);
	}
});

// Paired native-library fixtures: one networked GUI package built with no
// library, a library that declares no platform needs, one that needs IPv6, grid
// layout and L8 blending, and one that declares nothing (it may include lwIP
// or LVGL headers). lwIP IPv6, LVGL grid and the L8, AL88 and I1 blend formats
// are omitted unless a linked library needs them, and the manifest names it.
const networkGui = [`import {View,Text,render} from '@silicts/ui';
	import {createDisplay} from '@silicts/display';
	import * as wifi from '@silicts/wifi';
	const display=createDisplay();render(App,{display});
	function App(){return <View><Text>Network</Text></View>;}
	await wifi.connect({ssid:'SilicTS'});
	console.log('connected');`, 'network-gui.tsx'];

test('IPv6, LVGL grid and extra blend formats follow paired native-library fixtures', async () => {
	const description = describePackage(artifact(networkGui[0], { fileName: networkGui[1] }).binary);
	const features = firmwareFeatures(description), imports = description.nativeImports ?? [];
	assert.ok(features.gui && features.network, JSON.stringify(features));
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	const scratch = mkdtempSync(join(root, 'out', 'platform-needs-'));
	const exportId = 'native.panel-tool.draw.0123456789abcdef';
	// A project library installed as bind would install it, for the board only.
	function project(name, platformNeeds) {
		const directory = join(scratch, name), library = join(directory, '.uvm', 'libraries', 'panel-tool');
		mkdirSync(library, { recursive: true });
		writeFileSync(join(library, 'binding.json'), JSON.stringify({ format: 'uvm-native-binding-v1', id: 'panel-tool', module: '@silicts-libs/panel-tool',
			language: 'c', targets: ['esp32s3'], header: join(directory, 'panel.h'), abiVersion: 2, sources: [], includeDirectories: [directory], defines: [],
			revision: 'fixture', ...(platformNeeds ? { platformNeeds } : {}),
			exports: [{ name: 'draw', cName: 'draw', method: false, parameters: [], result: { type: 'void', cType: 'void' }, id: exportId, version: 1 }] }));
		writeFileSync(join(directory, 'uvm.lock.json'), JSON.stringify({ format: 'uvm-libraries-v1', libraries: [{ id: 'panel-tool', manifest: '.uvm/libraries/panel-tool/binding.json', provider: 'local' }] }));
		return directory;
	}
	const all = ['lvgl-draw-al88', 'lvgl-draw-i1', 'lvgl-draw-l8', 'lvgl-grid', 'lwip-ipv6'];
	const cases = {
		// The library is installed but not imported, so it is not linked.
		none: [project('none', []), [], { declared: null, ipv6: false, grid: false, formats: [] }],
		declaredNone: [project('declared-none', []), [exportId], { declared: true, needs: [], ipv6: false, grid: false, formats: [] }],
		needs: [project('needs', ['lvgl-draw-l8', 'lvgl-grid', 'lwip-ipv6']), [exportId], { declared: true, needs: ['lvgl-draw-l8', 'lvgl-grid', 'lwip-ipv6'], ipv6: true, grid: true, formats: ['al88', 'l8'] }],
		undeclared: [project('undeclared'), [exportId], { declared: false, needs: all, ipv6: true, grid: true, formats: ['al88', 'i1', 'l8'] }],
	};
	try {
		for (const [label, [directory, extra, expected]] of Object.entries(cases)) {
			const build = await prepareNativeBuild(directory, { target: 'esp32s3', directory: join(directory, 'native'), usedImports: [...imports.map(binding => binding.name), ...extra] });
			// The verifier accepts exactly the builder's per-library record.
			const libraryNeeds = validateFirmwareNativeLibraryNeeds(build.platformNeeds, build.libraries);
			assert.deepEqual(libraryNeeds, expected.declared === null ? [] : [{ id: 'panel-tool', declared: expected.declared, needs: expected.needs }], label);
			const nativeLibraries = projectLibraryIds(build.libraries), linked = expected.declared === null ? [] : ['panel-tool'];
			// lwIP: the IPv4-only overlay, the recorded reason and the linked stack.
			const network = firmwareNetworkSelection(features, imports, libraryNeeds);
			assert.deepEqual([network.ipv6, network.ipv6NeededBy], [expected.ipv6, expected.ipv6 ? linked : []], label);
			assert.equal(firmwareNetworkSdkconfigOverlays(features, imports, libraryNeeds).includes('sdkconfig.ipv4-only.defaults'), !expected.ipv6, label);
			const ip4 = '42000000 T ip4_input\n', ip6 = '42000100 T ip6_input\n42000200 T nd6_tmr\n';
			const options = { nativeImports: imports, nativeLibraries, libraryNeeds };
			assert.deepEqual(validateFirmwareNetworkSelection(network, features, ip4 + (expected.ipv6 ? ip6 : ''), options), network, label);
			assert.throws(() => validateFirmwareNetworkSelection(network, features, ip4 + (expected.ipv6 ? '' : ip6), options), /IPv6/, label);
			// LVGL: the generated switches and the linked grid and blend functions.
			const plan = firmwareWidgets(description, { nativeLibraries, libraryNeeds });
			assert.deepEqual(validateFirmwareWidgets(plan, description, { nativeLibraries, libraryNeeds }), plan, label);
			assert.deepEqual(plan.lvglNeededBy, { grid: expected.grid ? linked : [], ...Object.fromEntries(['al88', 'i1', 'l8'].map(format => [format, expected.formats.includes(format) ? linked : []])) }, label);
			const header = firmwareWidgetHeader(plan);
			assert.match(header, new RegExp(`#define UVM_LVGL_USE_GRID ${Number(expected.grid)}\n`), label);
			for (const format of ['al88', 'i1', 'l8']) assert.match(header, new RegExp(`#define UVM_LVGL_DRAW_SW_${format.toUpperCase()} ${Number(expected.formats.includes(format))}\n`), label);
			const optional = plan.components.filter(component => !['button', 'image', 'label'].includes(component));
			const kept = [...(expected.grid ? ['lv_grid_init'] : []), ...expected.formats.flatMap(format => [`lv_draw_sw_blend_image_to_${format}`, `lv_draw_sw_blend_color_to_${format}`])];
			const symbols = ['lv_draw_sw_blend_image_to_rgb565', 'lv_flex_init', ...optional.map(name => `lv_${name}_create`), ...kept].map(name => `42000000 T ${name}`).join('\n');
			assert.doesNotThrow(() => validateFirmwareWidgetSymbols(symbols, plan, { nativeLibraries }), label);
			if (kept.length) assert.throws(() => validateFirmwareWidgetSymbols(symbols.replace(`T ${kept[0]}`, 'T other'), plan, { nativeLibraries }), /missing LVGL/, label);
			else assert.throws(() => validateFirmwareWidgetSymbols(`${symbols}\n42000000 T lv_grid_init`, plan, { nativeLibraries }), /unused LVGL code/, label);
		}
	} finally { rmSync(scratch, { recursive: true, force: true }); }
});

// The selection records tools/firmware.mjs writes, built from the same
// derivations, with placeholders where only presence matters.
function currentFirmwareRecords(description, mode) {
	const lowering = mode === 'aot' ? { nativeDispatch: 'fast-only', aotAbiVersion: 10, legacyLowering: false } : {};
	const features = firmwareFeatures(description), fixed = mode === 'aot' ? lowering : undefined;
	const manifest = { mode, nativeLibraries: [], flashLayout: 'reference-4m', console: {}, driverPackages: [],
		packageValidation: { version: mode === 'aot' ? 3 : 2 }, cxxRuntime: {}, runtimeExecution: 'native-only', ...lowering,
		buildOptions: {}, debug: { pathPrefixes: { version: 1, prefixes: [] } }, testMode: false, consoleInput: false, features,
		cycleCollector: 'retained', entryScratch: true, ownerTurn: {}, fixedSections: {}, nativeLibraryNeeds: [], nativeData: false,
		audioDecoders: {}, videoDecoder: {}, guiWidgets: firmwareWidgets(description), fonts: description.fonts ?? [],
		fontValidation: 'build-time', fontCacheBytesPerInstance: 0, storage: [] };
	if (description.application?.boardPolicy) manifest.hardware = description.application;
	const ownerJobs = firmwareOwnerJobs(fixed, description), io = firmwareIoSelection(fixed, description, []);
	if (ownerJobs) manifest.ownerJobs = ownerJobs;
	if (io) manifest.ioSelection = io;
	if (features.network) manifest.networkSelection = firmwareNetworkSelection(features, description.nativeImports ?? [], []);
	const fonts = validateFirmwareFontSelection(description);
	if (fonts) manifest.fontSelection = fonts;
	return manifest;
}

test('firmware from a current package must carry every current selection record', () => {
	const cases = { idle: ownerTurnFixtures.idle, gui: ownerTurnFixtures.gui, network: networkGui };
	const present = {};
	for (const [label, [source, fileName]] of Object.entries(cases)) {
		const description = describePackage(artifact(source, { fileName }).binary);
		for (const mode of ['aot', 'vm']) {
			const manifest = currentFirmwareRecords(description, mode), tag = `${label} ${mode}`;
			assert.equal(validateFirmwareManifestRecords(manifest, CURRENT_PACKAGE_VERSION, description), true, tag);
			// Each absent record would skip its link proof, so each is rejected.
			const records = Object.keys(manifest).filter(name => name !== 'mode' && name !== 'nativeLibraries' && name !== 'debug');
			for (const name of records) {
				const { [name]: _removed, ...rest } = manifest;
				assert.throws(() => validateFirmwareManifestRecords(rest, CURRENT_PACKAGE_VERSION, description), new RegExp(`records \\(${name}\\)`), `${tag} ${name}`);
			}
			assert.throws(() => validateFirmwareManifestRecords({ ...manifest, debug: {} }, CURRENT_PACKAGE_VERSION, description), /debug\.pathPrefixes/, tag);
			// Older layouts of versioned records skip newer link proofs.
			assert.throws(() => validateFirmwareManifestRecords({ ...manifest, packageValidation: { version: 1 } }, CURRENT_PACKAGE_VERSION, description), /packageValidation version/, tag);
			if (manifest.networkSelection) assert.throws(() => validateFirmwareManifestRecords({ ...manifest, networkSelection: { ...manifest.networkSelection, version: 2 } }, CURRENT_PACKAGE_VERSION, description), /networkSelection version 3/, tag);
			if (manifest.guiWidgets) assert.throws(() => validateFirmwareManifestRecords({ ...manifest, guiWidgets: { ...manifest.guiWidgets, version: 1 } }, CURRENT_PACKAGE_VERSION, description), /guiWidgets version 2/, tag);
			// Older package versions keep their optional records.
			assert.equal(validateFirmwareManifestRecords({}, 37, description), false, tag);
			present[tag] = records;
		}
	}
	// The conditional records follow the verified package.
	assert.ok(!present['idle aot'].includes('fontSelection') && !present['idle aot'].includes('networkSelection'), present['idle aot'].join());
	assert.ok(present['gui aot'].includes('fontSelection') && present['gui aot'].includes('hardware'), present['gui aot'].join());
	assert.ok(present['network aot'].includes('networkSelection'), present['network aot'].join());
	assert.ok(present['idle aot'].includes('aotAbiVersion') && !present['idle vm'].includes('aotAbiVersion'));
	assert.throws(() => validateFirmwareManifestRecords({}, CURRENT_PACKAGE_VERSION, undefined), /verified package description/);
});

// Linked pair: SILICTS_OWNER_TURN_FIRMWARE has every owner-turn gate enabled,
// SILICTS_OWNER_TURN_CONTROL_FIRMWARE keeps them (for example an async GUI).
for (const [label, directory] of [
	['gated', process.env.SILICTS_OWNER_TURN_FIRMWARE],
	['control', process.env.SILICTS_OWNER_TURN_CONTROL_FIRMWARE],
]) {
	if (!directory) continue;
	test(`owner-turn ${label} firmware links exactly its selected paths`, async () => {
		const { ensureEspTools } = await import('../tools/setup-esp.mjs');
		const { firmwareDisassembler } = await import('../tools/verify-firmware.mjs');
		const manifest = JSON.parse(readFileSync(join(directory, 'firmware.json'), 'utf8'));
		const description = describePackage(readFileSync(join(directory, 'application.uvm')));
		const tools = await ensureEspTools();
		const tool = name => join(dirname(tools.gcc), basename(tools.gcc).replace(/gcc(\.exe)?$/, name + '$1'));
		const elf = join(directory, 'firmware.elf');
		const symbols = spawnSync(tool('nm'), ['-C', '--defined-only', elf], { env: tools.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout;
		validateFirmwareOwnerTurn(manifest, description, symbols, firmwareDisassembler(tool('nm'), tool('objdump'), elf, tools.env));
		const gates = ['nativeAsync', 'bindings', 'events', 'instructionCount'].map(key => manifest.ownerTurn[key]);
		if (label === 'gated') assert.deepEqual(gates, [false, false, false, false]);
		else assert.ok(gates.some(Boolean), JSON.stringify(manifest.ownerTurn));
	});
}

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
