// uVM GPIO and peripheral SDK compilation contracts. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { compileSource } from '../compiler/index.mjs';
import { validateHardwareConfig } from '../hardware/catalog.mjs';
import { configureAdc, configurePwm, configurePcnt, configureMcpwm, configureRmt } from '../sdk/hardware/peripherals/resources.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = 'uvm-esp32s3-reference';
const imports = `import {gpio,adc,pwm,ledc,pcnt,mcpwm,rmt} from '@uvm/hardware';`;
const compile = (source, files = {}) => compileSource(source, { target, fileName: join(root, 'out/gpio-sdk-main.tsx'), files });

test('peripheral resources and GPIO edges compile while unused SDK imports add no bindings', () => {
	assert.deepEqual(compile(`${imports}console.log('legacy');`), compile(`console.log('legacy');`));
	assert.equal(compile(`${imports}const button=gpio.input({pin:6,pull:'up'});console.log(button.read());`).readUInt16LE(4), 26);
	for (const source of [
		`const button=gpio.input({pin:6,pull:'up',edge:'both',debounceMs:30});button.onChange(level=>console.log(level));`,
		`const analog=adc.open({pin:1});console.log(analog.read());`,
		`const signal=pwm.open({pin:4,frequencyHz:1000});signal.setDuty(0.25);`,
		`const counter=pcnt.open({pin:15});console.log(counter.read());counter.clear();`,
		`const motor=mcpwm.open({pin:8,frequencyHz:20000});motor.setDuty(0);`,
		`const tx=rmt.open({pin:16});tx.transmit(new Uint32Array([rmt.symbol(true,500,false,500)]));`,
	]) {
		const binary = compile(imports + source);
		assert.equal(binary.toString('ascii', 0, 4), 'UVMQ');
		assert.equal(binary.readUInt16LE(4), 26);
	}
});

test('target validation maps ADC1 channels and independent peripheral controller identities', () => {
	const application = validateHardwareConfig({ target, peripherals: [
		configureAdc({ pin: 2 }), configurePwm({ pin: 4, frequencyHz: 1000 }),
		configurePwm({ pin: 5, frequencyHz: 5000 }), configureMcpwm({ pin: 8, frequencyHz: 20000 }),
		configurePcnt({ pin: 15 }), configureRmt({ pin: 16 }),
	] });
	assert.deepEqual(application.peripherals.map(value => [value.kind, value.channel]),
		[['adc', 1], ['ledc', 0], ['ledc', 1], ['mcpwm', 0], ['pcnt', 0], ['rmt', 0]]);
	assert.equal(application.peripherals[0].resolution, 12);
	assert.equal(application.peripherals[0].attenuation, 3);
	assert.equal(application.peripherals[5].frequency, 1000000);
});

test('pwm and ledc resolve to the same SDK declaration and retain module aliases', () => {
	const setup = `const output=pwm.open({pin:4,frequencyHz:1000});output.setDuty(0.5);console.log(output.readDuty());`;
	const baseline = compile(`import {pwm} from '@uvm/hardware';${setup}`);
	assert.deepEqual(compile(`import {ledc as pwm} from '@uvm/hardware';${setup}`), baseline);
	assert.deepEqual(compile(`import {output as pwm} from './gpio-exports';${setup}`, {
		'gpio-exports.ts': `export {ledc as output} from '@uvm/hardware';`,
	}), baseline);
});

test('peripheral options reject unavailable pins, conflicts and controller exhaustion at compilation', () => {
	for (const [source, error] of [
		[`const a=adc.open({pin:11});`, /ADC1/],
		[`const a=rmt.open({pin:19});`, /reserved/],
		[`const a=adc.open({pin:1});const b=gpio.input({pin:1});`, /conflicts/],
		[`const a=pwm.open({pin:4,frequencyHz:1000,channel:0});const b=ledc.open({pin:5,frequencyHz:5000,channel:0});`, /already configured/],
		[Array.from({ length: 5 }, (_, n) => `const p${n}=pwm.open({pin:${n + 8},frequencyHz:1000});`).join(''), /capacity/],
		[Array.from({ length: 3 }, (_, n) => `const p${n}=mcpwm.open({pin:${n + 8},frequencyHz:1000});`).join(''), /capacity/],
		[Array.from({ length: 5 }, (_, n) => `const p${n}=pcnt.open({pin:${n + 8}});`).join(''), /capacity/],
		[Array.from({ length: 5 }, (_, n) => `const p${n}=rmt.open({pin:${n + 8}});`).join(''), /capacity/],
	]) assert.throws(() => compile(imports + source), error);
});

test('peripheral schemas validate frequency, resolution, duties, pulse filtering and static setup', () => {
	for (const [source, error] of [
		[`const p=pwm.open({pin:4,frequencyHz:1000,resolutionBits:15});`, /resolutionBits/],
		[`const p=pwm.open({pin:4,frequencyHz:40000,resolutionBits:14});`, /divider/],
		[`const p=pwm.open({pin:4,frequencyHz:1,resolutionBits:10});`, /divider/],
		[`const p=pwm.open({pin:4,frequencyHz:1000,initialDuty:1.1});`, /duty/],
		[`const p=mcpwm.open({pin:8,frequencyHz:1234});`, /divide/],
		[`const p=pcnt.open({pin:15,filterNs:10001});`, /filterNs/],
		[`const p=rmt.open({pin:16,resolutionHz:2000000});`, /1000000/],
		[`function pin(){return 1;}const p=adc.open({pin:pin()});`, /literal|static|Unsupported/],
		[`function setup(){return adc.open({pin:1});}setup();`, /setup|Unsupported|executable|static/],
	]) assert.throws(() => compile(imports + source), error);
});

test('GPIO edge registration requires an input, one typed callback, and entry-level ownership', () => {
	for (const [source, error] of [
		[`const button=gpio.output({pin:7});button.onChange(level=>console.log(level));`, /input resource/],
		[`const button=gpio.input({pin:6});button.onChange(()=>{});`, /parameter/],
		[`const button=gpio.input({pin:6});button.onChange((level:number)=>{});`, /assignable|boolean/],
		[`const button=gpio.input({pin:6});button.onChange(async level=>{await Promise.resolve();});`, /synchronous callback/],
		[`const button=gpio.input({pin:6});button.onChange(level=>{});button.onChange(level=>{});`, /Only one/],
		[`const button=gpio.input({pin:6});function subscribe(){button.onChange(level=>{});}subscribe();`, /entry top level/],
		[`const button=gpio.input({pin:6,debounceMs:60001});`, /debounceMs/],
		[`const button=gpio.input({pin:6});let count=0;button.onChange(level=>{count++;});`, /capture startup local|mutable local/],
	]) assert.throws(() => compile(imports + source), error);
});

test('attachInterrupt declares an explicit trigger with optional level argument and removeInterrupt', () => {
	for (const source of [
		`const button=gpio.input({pin:6,pull:'up'});button.attachInterrupt(level=>console.log(level),'rising');`,
		`const trigger='falling';const button=gpio.input({pin:6});button.attachInterrupt(()=>console.log('pressed'),trigger);`,
		`const button=gpio.input({pin:6});button.attachInterrupt(level=>{},'both');button.removeInterrupt();`,
		`const button=gpio.input({pin:6});button.removeInterrupt();`,
	]) {
		const binary = compile(imports + source);
		assert.equal(binary.toString('ascii', 0, 4), 'UVMQ');
		assert.equal(binary.readUInt16LE(4), 26);
	}
});

test('attachInterrupt validates trigger, callback and exclusive top-level pin ownership', () => {
	for (const [source, error] of [
		[`const pin=gpio.output({pin:7});pin.attachInterrupt(level=>{},'both');`, /input resource/],
		[`const pin=gpio.input({pin:6});pin.attachInterrupt(level=>{});`, /arguments|trigger/],
		[`const pin=gpio.input({pin:6});pin.attachInterrupt(level=>{},'high');`, /assignable|trigger/],
		[`const pin=gpio.input({pin:6});pin.attachInterrupt((level:number)=>{},'rising');`, /assignable|boolean/],
		[`const pin=gpio.input({pin:6});pin.attachInterrupt(async level=>{await Promise.resolve();},'both');`, /synchronous callback/],
		[`const pin=gpio.input({pin:6});pin.attachInterrupt(level=>{},'rising');pin.attachInterrupt(level=>{},'falling');`, /Only one/],
		[`const pin=gpio.input({pin:6});pin.attachInterrupt(level=>{},'both');pin.onChange(level=>{});`, /Only one/],
		[`const pin=gpio.input({pin:6});pin.onChange(level=>{});pin.attachInterrupt(level=>{},'both');`, /Only one/],
		[`const pin=gpio.input({pin:6});function subscribe(){pin.attachInterrupt(level=>{},'both');}subscribe();`, /entry top level/],
		[`const pin=gpio.input({pin:6});function trigger():'both'{return 'both';}pin.attachInterrupt(level=>{},trigger());`, /static|literal|Unsupported/],
	]) assert.throws(() => compile(imports + source), error);
	assert.throws(() => compile(`${imports}import {View,Text,render} from '@silicts/ui';
		import {createDisplay} from '@silicts/display';const pin=gpio.input({pin:6});
		function detach():number{gpio.removeInterrupt(pin);return 1;}
		function Screen(){return <View><Text>{detach()}</Text></View>;}
		const display=createDisplay({driver:'st7789',width:320,height:240});render(Screen,{display});`),
		/Reactive|reactive|pure|hardware/);
});

test('GPIO mode methods and executable helpers retain opaque handles', () => {
	for (const module of ['@silicts/hardware', '@uvm/hardware']) {
		for (const mode of ['input', 'input-pullup', 'input-pulldown', 'output', 'output-open-drain']) {
			const binary = compile(`import {gpio,setMode,getMode,type GpioPin,type GpioMode} from '${module}';
				const pin=gpio.input({pin:6});
				function configure(value:GpioPin,mode:GpioMode):void{setMode(value,mode);console.log(getMode(value));}
				pin.setMode('${mode}');console.log(pin.getMode());configure(pin,'${mode}');`);
			assert.equal(binary.readUInt16LE(4), 26);
		}
	}
	assert.equal(compile(`import {gpio,setMode,getMode} from '@silicts/hardware';
		const pin=gpio.output({pin:7});pin.write(true);`).readUInt16LE(4), 26);
	assert.equal(compile(`${imports}const pin=gpio.input({pin:6});pin.setMode('output');pin.write(true);`).readUInt16LE(4), 26);
});

test('GPIO mode changes preserve static ownership and reject invalid shapes and hidden reactive effects', () => {
	for (const [source, error] of [
		[`const pin=gpio.input({pin:6});pin.setMode('analog');`, /assignable|GpioMode/],
		[`const pin=gpio.input({pin:6});pin.setMode();`, /argument/],
		[`const pin=gpio.input({pin:6});pin.setMode('output',{initial:true});`, /argument/],
		[`const pin=gpio.input({pin:6});pin.setMode('output');const other=gpio.output({pin:6});`, /conflicts/],
		[`const pin=gpio.output({pin:7});pin.setMode('input');const other=gpio.input({pin:7});`, /conflicts/],
	]) assert.throws(() => compile(imports + source), error);
	for (const action of [`gpio.setMode(pin,'output');return 1;`, `return gpio.getMode(pin)==='input'?1:0;`]) {
		assert.throws(() => compile(`${imports}import {View,Text,render} from '@silicts/ui';
			import {createDisplay} from '@silicts/display';const pin=gpio.input({pin:6});
			function access():number{${action}}function wrapper():number{return access();}
			function Screen(){return <View><Text>{wrapper()}</Text></View>;}
			const display=createDisplay({driver:'st7789',width:320,height:240});render(Screen,{display});`),
			/Reactive|reactive|pure|hardware/);
	}
});

test('peripheral handles cannot enter state or hide hardware reads in reactive helpers', () => {
	assert.throws(() => compile(`${imports}import {state} from '@uvm/core';const a=adc.open({pin:1});const s=state(a);`), /scalar|overload|assignable/);
	assert.throws(() => compile(`${imports}import {View,Text,render} from '@uvm/ui';import {createDisplay} from '@uvm/display';
		const a=adc.open({pin:1});function sample(){return a.read();}
		function Screen(){return <View><Text>{sample()}</Text></View>;}
		const display=createDisplay({driver:'st7789',width:320,height:240});render(Screen,{display});`), /Reactive|reactive|pure|hardware/);
	assert.throws(() => compile(`interface Adc {read():number;}function fake(value:Adc){return value.read();}
		${imports}const a=adc.open({pin:1});console.log(fake(a));`), /Runtime function values|Unsupported|executable|native|scalar/);
});

test('RMT symbol packing is executable SDK source rather than compiler API dispatch', () => {
	const source = `${imports}console.log(rmt.symbol(true,500,false,500));`;
	const helper = join(root, 'sdk/hardware/peripherals/rmt.ts');
	const text = readFileSync(helper, 'utf8');
	const altered = text.replace('return duration0 +', 'return 1 + duration0 +');
	assert.notEqual(altered, text);
	const binary = compile(source);
	assert.equal(binary.readUInt16LE(4), 26);
	assert.throws(() => compile(source, { [helper]: altered }), /cannot replace trusted SDK sources/);
	// The same TS helper in application space must produce the same code,
	// and changing only its arithmetic must change the compiled package.
	const local = `import {symbol} from './rmt-local';console.log(symbol(true,500,false,500));`;
	assert.deepEqual(compile(local, { 'rmt-local.ts': text }), binary);
	assert.notDeepEqual(compile(local, { 'rmt-local.ts': altered }), binary);
});
