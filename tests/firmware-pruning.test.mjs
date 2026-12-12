// SilicTS reachable firmware inputs. Project license not selected.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const fixture = readFileSync(new URL('./fixtures/firmware-pruning.ts', import.meta.url), 'utf8');
const markers = fixture.match(/SILICTS_\w+/g);
const artifact = (text, options = {}) => compileSourceArtifact(text, {
	fileName: 'prune.ts', packageVersion: 38, target: 'ES3C28P', ...options,
});
function checkBytes(bytes, label) {
	for (const marker of markers) {
		assert.equal(bytes.includes(marker), marker.includes('_ALIVE_'), label + ' ' + marker);
	}
}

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

// After building the fixture, use this variable to check its actual linked
// outputs. A positive marker guards against scanning a stale or unrelated file.
if (process.env.SILICTS_PRUNING_FIRMWARE) {
	test('unused data is absent from linked ESP32 firmware', () => {
		for (const name of ['application.uvm', 'firmware.elf', 'firmware.bin']) {
			checkBytes(readFileSync(join(process.env.SILICTS_PRUNING_FIRMWARE, name)), name);
		}
		const ir = readFileSync(join(process.env.SILICTS_PRUNING_FIRMWARE, 'application.ll'), 'utf8');
		assert.equal((ir.match(/^define i32 @uvm_aot_fn_/gm) ?? []).length,
			artifact(fixture).sourceMap.functions.length);
	});
}
