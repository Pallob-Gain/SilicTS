// uVM prototype compiler tests. A project license has not yet been selected.

import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compileApp } from './bootstrap.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { decodeStyle } from '../compiler/widget-records.mjs';

const imports = 'import { View, Text, Button, state } from "@uvm/ui";';
const app = body => `${imports}\nexport function App() { ${body} }`;

function decode(buffer) {
	const version = buffer.readUInt16LE(4);
	let offset = 16;
	const u8 = () => buffer.readUInt8(offset++);
	const u16 = () => { const value = buffer.readUInt16LE(offset); offset += 2; return value; };
	const u32 = () => { const value = buffer.readUInt32LE(offset); offset += 4; return value; };
	const string = () => { const length = u32(), value = buffer.toString('utf8', offset, offset + length); offset += length; return value; };
	const count = u16();
	const constants = [];
	for (let index = 0; index < count; index++) {
		const kind = u8();
		if (kind === 0) constants.push(null);
		else if (kind === 1) { constants.push(buffer.readDoubleLE(offset)); offset += 8; }
		else if (kind === 2) constants.push(Boolean(u8()));
		else if (kind === 4) constants.push(undefined);
		else if (kind === 5) {
			const primitive = u8(), bits = buffer.readBigUInt64LE(offset); offset += 8;
			assert.ok(primitive >= 1 && primitive <= 9, 'Native constant has a scalar width');
			constants.push({ primitive, bits });
		} else {
			assert.equal(kind, 3, 'Expected a string constant in this fixture');
			constants.push(string());
		}
	}
	const states = Array.from({ length: u16() }, () => ({ name: constants[u16()], initial: constants[u16()] }));
	const functions = Array.from({ length: u16() }, () => {
		const name = constants[u16()], registers = u16(), count = u32();
		const instructions = Array.from({ length: count }, () => [u8(), u8(), u16(), u32()]);
		return { name, registers, instructions };
	});
	const widgets = Array.from({ length: u16() }, () => {
		const widget = { kind: u8(), parent: u16(), text: constants[u16()] };
		if (version < 37) return { ...widget, style: JSON.parse(constants[u16()]) };
		const record = decodeStyle(buffer, offset); offset = record.offset;
		return { ...widget, style: record.style };
	});
	const bindings = Array.from({ length: u16() }, () => ({ widget: u16(), fn: u16() }));
	const events = Array.from({ length: u16() }, () => ({ widget: u16(), fn: u16() }));
	let application = null, startup;
	if (version >= 2) {
		startup = u16();
		const target = string(), chip = string(), revision = string();
		const buses = Array.from({ length: u16() }, () => ({ kind: u8(), port: u8(), pinA: u16(), pinB: u16(), pinC: u16(), frequencyHz: u32() }));
		const gpios = Array.from({ length: u16() }, () => ({ pin: u16(), direction: u8(), initial: Boolean(u8()), pull: u8() }));
		let display = null;
		if (u8()) {
			display = { driver: string(), width: u16(), height: u16(), connection: u8() };
			if (display.connection === 1) Object.assign(display, { bus: u16(), cs: u16(), dc: u16(), reset: u16(), frequencyHz: u32(), mode: u8() });
			else if (display.connection === 2) Object.assign(display, { bus: u16(), address: u8(), reset: u16() });
		}
		application = { target, chip, revision, buses, gpios, display };
	}
	// These fixtures use empty peripheral tables and bounded callable tables. Consume every
	// documented section so a new GUI package cannot hide unexpected trailing data.
	if (version >= 3) assert.equal(u16(), 0, 'UART count');
	if (version >= 4) assert.equal(u16(), 0, 'Handler count');
	if (version >= 5) { assert.equal(u16(), 0, 'Asset count'); assert.equal(u16(), 0, 'Image count'); }
	if (version >= 6) { assert.equal(u16(), 0, 'Property binding count'); assert.equal(u16(), 0, 'Progress count'); }
	if (version >= 7) assert.equal(u16(), 0, 'Serial data callback count');
	if (version >= 9) {
		for (let count = u16(); count > 0; count--) {
			assert.ok(u16() < functions.length, 'Callable function is present');
			assert.ok(u8() <= 32, 'Callable arity is bounded');
		}
		assert.equal(u16(), 0, 'Native import count');
	}
	if (version >= 10) { assert.equal(u16(), functions.length); offset += functions.length * 2; }
	if (version >= 12) { assert.equal(u16(), 0, 'Peripheral count'); assert.equal(u16(), 0, 'GPIO callback count'); }
	if (version >= 13) { assert.equal(u16(), functions.length); offset += functions.length * 2; }
	if (version >= 15) assert.equal(u16(), 0, 'Web resource count');
	if (version >= 16) { assert.equal(u8(), 0, 'Display-only fixture has no touch controller'); application.touch = null; }
	if (version >= 17) {
		assert.equal(u8(), application.display ? 1 : 0, 'Orientation presence matches display');
		if (application.display) Object.assign(application.display, {
			rotation: u16(), mirrorX: Boolean(u8()), mirrorY: Boolean(u8()), colorOrder: u8() ? 'bgr' : 'rgb', invertColor: Boolean(u8()),
		});
	}
	if (version >= 19) assert.equal(u16(), 0, 'Native widget descriptor count');
	if (version >= 20) assert.equal(u8(), 0, 'Touch calibration flags');
	if (version >= 21) assert.equal(u16(), 0, 'Storage drive count');
	if (version >= 26) {
		const policyVersion = u8();
		assert.equal(policyVersion, application.chip === 'desktop' ? 1 : 3, 'Board policy schema');
		assert.match(string(), /^[0-9a-f]{64}$/, 'Board configuration identity');
		const pins = u16(); offset += pins * 4;
		for (let index = 0; index < 3; index++) { const ports = u8(); offset += ports; }
		const frequencies = u8(); offset += frequencies * 2;
		u8(); // Flash capacity.
		if (u8()) offset += 7; // Optional console UART.
		u16(); // Backlight pin.
		const adcPins = u8(); offset += adcPins + 4;
		for (let drivers = u8(); drivers > 0; drivers--) {
			string(); string(); assert.match(string(), /^[0-9a-f]{64}$/);
			u8(); u8();
			if (u8()) { offset += 6; const sizes = u8(); offset += sizes * 4; }
			u16(); u32();
		}
		if (policyVersion >= 2) { const ports = u8(); offset += ports; }
		if (policyVersion >= 3) { assert.equal(u8(), 2, 'Octal PSRAM'); assert.equal(u8(), 8, 'PSRAM capacity'); }
	}
	if (version >= 27) {
		const fonts = u16();
		for (let count = fonts; count > 0; count--) {
			assert.equal(u8(), 0, 'TrueType font format');
			const length = u32(); u32();
			if (u8()) string(); else offset += length;
		}
		if (fonts) {
			const families = u16(); offset += families * 4;
			assert.ok(u16() < families, 'Default font family');
			const refs = u16(); offset += refs * 4;
		}
	}
	if (version >= 28) assert.equal(u8(), 0, 'Audio codec presence');
	assert.equal(version, CURRENT_PACKAGE_VERSION);
	assert.ok([0x101, 0x103].includes(u32()), 'Typed register and call contracts');
	assert.equal(u16(), functions.length, 'One register table per function');
	const rep = () => assert.ok(u16() < 15, 'Valid UVM40 representation');
	for (const { registers } of functions) {
		assert.equal(u16(), registers, 'One representation per register');
		for (let slot = 0; slot < registers; slot++) rep();
	}
	for (const { registers } of functions) {
		const arity = u8(), flags = u8();
		assert.ok(arity <= registers && (flags & ~7) === 0 || flags === 12, 'Bounded function signature');
		rep();
		for (let slot = 0; slot < arity; slot++) rep();
	}
	assert.equal(offset, buffer.length, 'All bytes belong to the documented package sections');
	return { constants, states, functions, widgets, bindings, events, application, startup };
}

test('counter compiles into a checksummed binary with stable widget and state references', () => {
	const binary = compileApp(app(`
		const count = state(0);
		return <View style={{flex: 1, backgroundColor: '#101010'}}>
			<Text>Counter: {count.value}</Text>
			<Text>Double: {count.value * 2}</Text>
			<Button onClick={() => count.value++}>Increase</Button>
			<Button onClick={() => count.value--}>Decrease</Button>
			<Button onClick={() => count.value = 0}>Reset</Button>
		</View>;
	`));
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	assert.equal(binary.readUInt16LE(6), CURRENT_PACKAGE_VERSION);
	assert.equal(binary.readUInt32LE(8), binary.length - 16);
	assert.equal(binary.readUInt32LE(12), crc32(binary.subarray(16)));
	const output = decode(binary);
	assert.deepEqual(output.states, [{ name: 'count', initial: { primitive: 6, bits: 0n } }]);
	assert.equal(output.widgets.length, 6);
	assert.deepEqual(output.widgets.map(widget => widget.parent), [65535, 0, 0, 0, 0, 0]);
	assert.deepEqual(output.bindings.map(binding => binding.widget), [1, 2]);
	assert.deepEqual(output.events.map(event => event.widget), [3, 4, 5]);
	assert.deepEqual(output.widgets.slice(3).map(widget => widget.text), ['Increase', 'Decrease', 'Reset']);
	assert.ok(!binary.includes(Buffer.from('export function App')), 'Source is not embedded or executed');
});

test('CRC implementation matches the standard check vector', () => {
	assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('static JSX supports nested Views, literal text entities and normalized whitespace', () => {
	const output = decode(compileApp(app(`return <View><View><Text>
		Hello &amp; world &#x1F680;
		second line
	</Text></View></View>;`)));
	assert.deepEqual(output.widgets.map(widget => widget.parent), [65535, 0, 1]);
	assert.equal(output.widgets[2].text, 'Hello & world 🚀 second line');
	assert.equal(output.functions.length, 1, 'Only the bootstrap startup function');
});

test('conditional bindings and bounded-loop handlers compile through the same language pipeline', () => {
	const output = decode(compileApp(app(`
		const enabled = state(true); const count = state(0);
		return <View><Text>{enabled.value ? count.value : 0}</Text>
		<Button onClick={() => { let n = 0; while (n < 2) { count.value += 1; n++; }
			if (count.value > 2) { enabled.value = false; } else { enabled.value = true; }
		}}>Run</Button></View>;
	`)));
	assert.equal(output.states.length, 2);
	assert.equal(output.bindings.length, 1);
	assert.equal(output.events.length, 1);
	const binding = output.functions[output.bindings[0].fn];
	assert.ok(binding.instructions.some(instruction => instruction[0] === 15));
	assert.ok(!binding.instructions.some(instruction => instruction[0] === 2));
});

test('real TypeScript checking rejects state assignments of incompatible types', () => {
	assert.throws(() => compileApp(app(`const count = state(0); return <View>
		<Button onClick={() => count.value = 'bad'}>Bad</Button></View>;`)), /App\.tsx:\d+:\d+:.*not assignable/);
});

test('unsupported language features report a source location instead of being ignored', () => {
	const sources = [
		app('const values = [1, 2]; return <View/>;'),
		app('return <View><Text>{Math.random()}</Text></View>;'),
		app('return <View>{true ? <Text>A</Text> : <Text>B</Text>}</View>;'),
		app('const count = state(0); return <View><Text>{count.value++}</Text></View>;'),
	];
	for (const source of sources) assert.throws(() => compileApp(source), /App\.tsx:\d+:\d+:/);
});

test('unknown JSX properties and invalid styles are rejected; state-driven styles become bindings', () => {
	assert.throws(() => compileApp(app('return <View mystery={1}/>;')), /mystery/);
	assert.throws(() => compileApp(app('return <View style={{width: -1}}/>;')), /nonnegative/);
	// A non-static style value compiles to a typed reactive binding, not a static record entry.
	const reactive = compileApp(app('const count = state(0); return <View style={{width: count.value}}/>;'));
	const fixed = compileApp(app('const count = state(0); return <View style={{width: 0}}/>;'));
	assert.equal(reactive.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	assert.notDeepEqual(reactive, fixed);
	assert.throws(() => compileApp(app('const name = state("red"); return <View style={{backgroundColor: name.value}}/>;')),
		/Reactive backgroundColor must be a color string literal or a 0xRRGGBBAA number/);
	assert.throws(() => compileApp(app('const count = state(0); return <View style={{flexDirection: count.value}}/>;')), /not assignable/);
});

test('static state folds constant expressions but rejects calls and non-finite f64 literals', () => {
	const folded = decode(compileApp(app('const count = state(1 + 2); return <View/>;')));
	assert.deepEqual(folded.states[0].initial, { primitive: 6, bits: 3n });
	assert.throws(() => compileApp(app('const count = state<int>(Math.sqrt(2)); return <View/>;')), /literal initializer/);
	assert.throws(() => compileApp(app('const count = state<f64>(1e999); return <View/>;')), /finite/);
});

const componentSource = `import { View, Text, Button } from '@uvm/ui';
import { state } from '@uvm/core';
export function App() { const count = state(0); return <View><Text>Count: {count.value}</Text>
<Button onClick={() => count.value++}>Increment</Button></View>; }`;

test('main.ts compiles a display-free startup with logging and scalar state', () => {
	const binary = compileSource(`import { log, state } from '@uvm/core';
		const count = state(0); count.value = 2; const first = count.value; log(first);`, { fileName: 'main.ts' });
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	assert.equal(binary.readUInt16LE(6), CURRENT_PACKAGE_VERSION);
	assert.equal(binary.readUInt32LE(12), crc32(binary.subarray(16)));
	const output = decode(binary);
	assert.deepEqual(output.widgets, []);
	assert.equal(output.application.target, 'desktop');
	assert.equal(output.application.display, null);
	assert.equal(output.functions[output.startup].name, 'startup');
	assert.ok(output.functions[output.startup].instructions.some(instruction => instruction[0] === 18));
	assert.ok(output.functions[output.startup].instructions.some(instruction => instruction[0] === 2));
});

test('named component imports and explicit target pins become a complete SPI display descriptor', () => {
	const source = `import { createDisplay } from '@uvm/display'; import { render } from '@uvm/ui';
		import { spi } from '@uvm/hardware'; import { target } from '@uvm/target';
		import { App as Counter } from './App';
		const bus = spi.open({port:'SPI2', pins:{sck:target.pins.DISPLAY_SCK, mosi:target.pins.DISPLAY_MOSI}});
		const display = createDisplay({driver:'st7789',width:320,height:240,
			connection:{bus, cs:target.pins.DISPLAY_CS, dc:target.pins.DISPLAY_DC, reset:target.pins.DISPLAY_RESET}});
		render(Counter, {display});`;
	const output = decode(compileSource(source, { fileName: 'virtual-project/main.ts', target: 'uvm-esp32s3-reference', files: { 'App.tsx': componentSource } }));
	assert.equal(output.application.chip, 'esp32s3');
	assert.deepEqual(output.application.buses, [{ kind: 0, port: 2, pinA: 12, pinB: 11, pinC: 65535, frequencyHz: 0 }]);
	assert.deepEqual(output.application.display, { driver: 'st7789', width: 320, height: 240, connection: 1, bus: 0, cs: 10, dc: 9, reset: 8, frequencyHz: 20000000, mode: 0,
		rotation: 90, mirrorX: false, mirrorY: false, colorOrder: 'rgb', invertColor: false });
	assert.equal(output.widgets.length, 3);
	assert.deepEqual(output.states, [{ name: 'count', initial: { primitive: 6, bits: 0n } }]);
});

test('headless GPIO uses resource indices, pulled input defaults and executable read/write opcodes', () => {
	const source = `import {log as print} from '@uvm/core'; import {gpio as pins} from '@uvm/hardware';
		const led = pins.output({pin:7}); const button = pins.input({pin:6,pull:'up'});
		const alias = led; alias.write(button.read()); print(alias.read());`;
	const output = decode(compileSource(source, { fileName: 'main.ts', target: 'uvm-esp32s3-reference' }));
	assert.deepEqual(output.application.gpios, [{ pin: 7, direction: 1, initial: false, pull: 0 }, { pin: 6, direction: 0, initial: true, pull: 1 }]);
	const instructions = output.functions[output.startup].instructions;
	assert.deepEqual(instructions.filter(instruction => instruction[0] === 20).map(instruction => instruction[2]), [1, 0]);
	assert.deepEqual(instructions.filter(instruction => instruction[0] === 19).map(instruction => instruction[2]), [0]);
	assert.equal(output.widgets.length, 0);
});

test('I2C display configuration and imported static dimensions are resolved without source execution', () => {
	const source = `import {createDisplay} from '@uvm/display'; import {render} from '@uvm/ui'; import {i2c} from '@uvm/hardware';
		import {App} from './App'; import {width,height} from './dimensions';
		const bus=i2c.open({port:'I2C0',pins:{sda:4,scl:5}});
		const display=createDisplay({driver:'ssd1306',width,height,connection:{bus,address:0x3c}}); render(App,{display});`;
	const output = decode(compileSource(source, { fileName: 'main.ts', target: 'uvm-esp32s3-reference', files: { 'App.tsx': componentSource, 'dimensions.ts': 'export const width: u16=128; export const height: u16=64;' } }));
	assert.deepEqual(output.application.buses, [{ kind: 1, port: 0, pinA: 4, pinB: 5, pinC: 65535, frequencyHz: 400000 }]);
	assert.deepEqual(output.application.display, { driver: 'ssd1306', width: 128, height: 64, connection: 2, bus: 0, address: 0x3c, reset: 65535,
		rotation: 0, mirrorX: false, mirrorY: false, colorOrder: 'rgb', invertColor: false });
});

test('unused imported module effects are emitted and entry cycles are rejected at their source', () => {
	const source = `import {log} from '@uvm/core'; import {unused} from './side-effects'; log('start');`;
	for(const text of [`import {log} from '@uvm/core'; export const unused=1; log('must not disappear');`,`import {log} from '@uvm/core'; function initialize(){log('must not disappear');return 1;} export const unused=initialize();`]) {
		const output=decode(compileSource(source,{fileName:'main.ts',files:{'side-effects.ts':text}}));
		assert.equal(output.functions.flatMap(fn=>fn.instructions).filter(instruction=>instruction[0]===18).length,2);
	}
	assert.throws(() => compileSource(`import {unused} from './other'; export const value=1;`, {
		fileName: 'main.ts', files: { 'other.ts': `import {value} from './main'; export const unused=1;` },
	}), /Circular.*imports/);
});

test('bootstrap configuration rejects conflicting pins, unknown aliases, and unmounted displays', () => {
	assert.throws(() => compileSource(`import {gpio} from '@uvm/hardware'; const a=gpio.output({pin:7}); const b=gpio.input({pin:7});`, { fileName: 'main.ts' }), /conflicts/);
	assert.throws(() => compileSource(`import {gpio} from '@uvm/hardware'; import {target} from '@uvm/target'; const a=gpio.output({pin:target.pins.TYPO});`, { fileName: 'main.ts' }), /Unknown static property.*TYPO/);
	assert.throws(() => compileSource(`import {createDisplay} from '@uvm/display'; const display=createDisplay({driver:'virtual',width:320,height:240});`, { fileName: 'main.ts' }), /created display must be used/);
	assert.throws(() => compileSource(app('return <View/>;'), { target: 'desktop' }), /main\.ts bootstrap/);
});

test('hardware resource opens inside components and mutable bootstrap configuration are rejected', () => {
	const main = `import {createDisplay} from '@uvm/display'; import {render} from '@uvm/ui'; import {App} from './App';
		const display=createDisplay({driver:'virtual',width:320,height:240}); render(App,{display});`;
	assert.throws(() => compileSource(main, { fileName: 'main.ts', files: { 'App.tsx': `import {View} from '@uvm/ui'; import {gpio} from '@uvm/hardware';
		export function App(){const pin=gpio.output({pin:7}); return <View/>;}` } }), /App\.tsx:\d+:\d+:.*Component declarations/);
	assert.throws(() => compileSource(`import {gpio} from '@uvm/hardware'; let number=7; const led=gpio.output({pin:number});`, { fileName: 'main.ts' }), /Configuration requires a const/);
});

test('global console.log uses one LOG per call and converts only unjoined scalars with TEXT', () => {
	const output = decode(compileSource(`console.log(); console.log('values', 2, true, null);`, { fileName: 'main.ts' }));
	const instructions = output.functions[output.startup].instructions;
	assert.equal(instructions.filter(instruction => instruction[0] === 18).length, 2);
	// The string and integer join directly. Boolean and null retain their conversions.
	assert.deepEqual(instructions.filter(([op]) => op === 17 || op === 18).map(([op]) => op), [18, 17, 17, 18]);
	const firstLog = instructions.findIndex(instruction => instruction[0] === 18);
	const empty = instructions.slice(0, firstLog).find(instruction => instruction[0] === 0 && instruction[1] === instructions[firstLog][1]);
	assert.equal(output.constants[empty[2]], '');
	assert.ok(output.constants.includes(' '));
	assert.ok(instructions.every(instruction => instruction[0] <= 20), 'No additional ABI opcode is introduced');
});

test('console arguments preserve left-to-right effects and are evaluated exactly once', () => {
	const output = decode(compileSource(`import {state} from '@uvm/core'; const count=state(0);
		console.log(count.value++, count.value++, count.value);`, { fileName: 'main.ts' }));
	const instructions = output.functions[output.startup].instructions;
	assert.deepEqual(instructions.filter(instruction => [1, 2, 18].includes(instruction[0])).map(instruction => instruction[0]), [1, 2, 1, 2, 1, 18]);
	// A proven number joins the text without a conversion of its own.
	assert.equal(instructions.filter(instruction => instruction[0] === 17).length, 0);
});

test('console rejects unsupported methods and native call syntax', () => {
	for (const source of [
		`console.warn('unsupported');`,
		`console?.log('optional');`,
		`console.log?.('optional');`,
		`console.log<number>(1);`,
		`const list = [1, 2]; console.log(...list);`,
	]) assert.throws(() => compileSource(source, { fileName: 'main.ts' }), /main\.ts:\d+:\d+:/);
});

test('a shadowed console is never recognized as the SDK intrinsic', () => {
	const output = decode(compileSource(`{ const console = { log(value: string) { return value; } }; console.log('not the SDK'); }`, { fileName: 'main.ts' }));
	assert.equal(output.functions.flatMap(fn => fn.instructions).filter(instruction => instruction[0] === 18).length, 0);
});

test('console logging remains forbidden in reactive bindings', () => {
	const source = `import {createDisplay} from '@uvm/display'; import {render} from '@uvm/ui'; import {App} from './App';
		const display=createDisplay({driver:'virtual',width:320,height:240}); render(App,{display});`;
	assert.throws(() => compileSource(source, { fileName: 'main.ts', files: { 'App.tsx': `import {View,Text} from '@uvm/ui';
		function value(){console.log('bad binding');return 'text';} export function App(){return <View><Text>{value()}</Text></View>;}` } }), /Reactive bindings cannot call helpers.*logging/);
});

test('void-returning calls cannot be consumed as expression values', () => {
	assert.throws(() => compileSource("console.log(console.log('inner'));", { fileName: 'main.ts' }), /A void result cannot be stored, narrowed or used/);
});
