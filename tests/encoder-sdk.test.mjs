// SilicTS quadrature encoder compilation contracts. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { validateHardwareConfig } from '../hardware/catalog.mjs';
import { configureEncoder, configureEncoderGenerator, configurePcnt, configureRmt } from '../sdk/hardware/peripherals/resources.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = 'uvm-esp32s3-reference';
const imports = `import {pcnt,rmt,gpio} from '@silicts/hardware';`;
const compile = source => compileSource(imports + source, { target, fileName: join(root, 'out/encoder-sdk-main.tsx') });
const input = (a, b) => configureEncoder({ pins: { a, b } });
const output = (a, b) => configureEncoderGenerator({ pins: { a, b }, frequencyHz: 1000 });
const validate = peripherals => validateHardwareConfig({ target, peripherals }).peripherals;

test('encoder resources compile while unused imports add no bindings', () => {
	assert.deepEqual(compile(`console.log('unused');`), compileSource(`console.log('unused');`, { target, fileName: join(root, 'out/encoder-sdk-main.tsx') }));
	assert.equal(compile(`const p=pcnt.open({pin:4});console.log(p.read());`).readUInt16LE(4), 26);
	for (const source of [
		`const p=pcnt.openEncoder({pins:{a:4,b:5}});console.log(p.read());p.clear();`,
		`const p=rmt.openEncoder({pins:{a:8,b:9},frequencyHz:1000});p.generate(10,1);p.start(-1);p.stop();`,
	]) {
		const binary = compile(source);
		assert.equal(binary.toString('ascii', 0, 4), 'UVMQ');
		assert.equal(binary.readUInt16LE(4), 26);
	}
});

test('encoder resources share PCNT and RMT capacity with existing peripherals', () => {
	const records = validate([configurePcnt({pin:1}), input(4, 5), output(8, 9), configureRmt({pin:10}), configureRmt({pin:11})]);
	assert.deepEqual(records.map(p => [p.kind, p.channel, p.pinB]), [
		['pcnt', 0, undefined], ['encoder', 1, 5], ['encoder-generator', 0, 9], ['rmt', 2, undefined], ['rmt', 3, undefined],
	]);
	assert.equal(validate([configureRmt({pin:10}), output(8, 9), configureRmt({pin:11})])[1].channel, 1);
	assert.throws(() => validate([output(8, 9), output(10, 11)]), /one synchronized/);
	assert.throws(() => validate([output(8, 9), ...[10,11,12].map(pin => configureRmt({pin}))]), /capacity/);
	assert.throws(() => validate([input(4, 5), ...[8,9,10,11].map(pin => configurePcnt({pin}))]), /capacity/);
	assert.throws(() => validate([input(4, 5), configureRmt({pin:5})]), /conflicts/);
	assert.throws(() => validate([input(4, 19)]), /reserved/);
});

test('encoder options require distinct available pins and exact bounded waveform periods', () => {
	for (const [source, pattern] of [
		[`const p=pcnt.openEncoder({pins:{a:4,b:4}});`, /different pins/],
		[`const p=pcnt.openEncoder({pins:{a:4}});`, /missing|property|Property/],
		[`const p=pcnt.openEncoder({pins:{a:4,b:5},filterNs:10001});`, /filterNs/],
		[`const p=rmt.openEncoder({pins:{a:8,b:9},frequencyHz:9});`, /frequencyHz/],
		[`const p=rmt.openEncoder({pins:{a:8,b:9},frequencyHz:25001});`, /frequencyHz/],
		[`const p=rmt.openEncoder({pins:{a:8,b:9},frequencyHz:1234});`, /divide/],
		[`const p=rmt.openEncoder({pins:{a:8,b:9},frequencyHz:1000});p.start(0);`, /assignable|direction/],
		[`const p=pcnt.openEncoder({pins:{a:4,b:5}});const g=gpio.input({pin:5});`, /conflicts/],
	]) assert.throws(() => compile(source), pattern);
});

test('encoder hardware effects remain forbidden inside reactive helpers', () => {
	assert.throws(() => compile(`import {View,Text,render} from '@silicts/ui';
		import {createDisplay} from '@silicts/display';
		const encoder=pcnt.openEncoder({pins:{a:4,b:5}});
		function position(){return encoder.read();}
		function Screen(){return <View><Text>{position()}</Text></View>;}
		const display=createDisplay({driver:'st7789',width:320,height:240});render(Screen,{display});`),
		/Reactive|reactive|pure|hardware/);
});
