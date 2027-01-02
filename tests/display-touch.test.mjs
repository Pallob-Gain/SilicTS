// SilicTS display/touch compiler-to-runtime contract tests. Project license not selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource, compileSourceArtifact } from '../compiler/index.mjs';
import { validateHardwareConfig } from '../hardware/catalog.mjs';
import { packageSections } from './package-sections.mjs';
import { resolveDisplayDefaults, resolveDisplayOrientation } from '../hardware/gui-defaults.mjs';
import { configureDisplay } from '../sdk/display/bindings.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const reference = 'uvm-esp32s3-reference', hosyond = 'hosyond-esp32s3-2.8cap';
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'display-touch-test-')); });
after(() => {
	if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); }
});
function compile(setup, target = hosyond, scope = '@silicts', files = {}) {
	return compileSource(`import {createDisplay} from '${scope}/display';
		import {createTouch} from '${scope}/touch';import {i2c,spi,gpio} from '${scope}/hardware';
		import {render} from '${scope}/ui';import {App} from './app';${setup}`, {
		fileName: join(temporary, 'main.ts'), target,
		files: { 'app.tsx': `import {View,Text,Button,state} from '${scope}/ui';
			export function App(){const count=state(0);return <View><Text>{count.value}</Text><Button onClick={()=>count.value++}>Tap</Button></View>;}`, ...files },
	});
}
function inspect(binary, commands) {
	const file = join(temporary, `${sequence++}.uvm`); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file, ...(commands ? [] : ['--inspect'])], {
		cwd: root, encoding: 'latin1', windowsHide: true, timeout: 10000,
		input: [...(commands ?? []), 'quit', ''].join('\n'), maxBuffer: 4 * 1024 * 1024,
	});
	assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr || result.stdout);
	return decodeReplies(runtime, file, result.stdout);
}
const defaults = `const display=createDisplay({width:240,height:320,rotation:0});const touch=createTouch({});render(App,{display,touch});`;

test('simulator display edges change preview metadata without changing package bytes', () => {
	const build = options => compileSourceArtifact(`import {createDisplay} from '@silicts/display';
		import {render,View} from '@silicts/ui';
		const display=createDisplay(${options});function App(){return <View/>;}render(App,{display});`, {
		fileName: join(temporary, 'edge.tsx'), target: 'waveshare-esp32-s3-touch-lcd-1.28',
	});
	const onboard = build('');
	assert.deepEqual(onboard.sourceMap.simulator, { edge: 'rounded' });
	for (const [options, expected] of [
		["{edge:'rect'}", undefined],
		["{edge:'fillet'}", { edge: 'fillet', cornerRadius: 24 }],
		["{edge:'fillet',cornerRadius:14.5}", { edge: 'fillet', cornerRadius: 14.5 }],
	]) {
		const preview = build(options);
		assert.deepEqual(preview.sourceMap.simulator, expected);
		assert.deepEqual(preview.binary, onboard.binary);
	}
	assert.throws(() => build("{edge:'circle'}"), /Display edge|not assignable/);
	assert.throws(() => build("{edge:'fillet',cornerRadius:121}"), /cornerRadius/);
});

test('display mirror options override board defaults per axis without changing the package contract', () => {
	const source = options => `const touch=createTouch();const display=createDisplay({touch,${options}});render(App,{display});`;
	const original = compile(source(''));
	const originalTouch = inspect(original)[0].application.touch;
	assert.deepEqual(compile(source('mirrorX:true,mirrorY:false')), original, 'Explicit board calibration preserves existing bytes');
	for (const [options, expected] of [
		['mirrorX:false', [false, false]], ['mirrorY:true', [true, true]],
		['mirrorXY:false', [false, false]], ['mirrorXY:true', [true, true]],
		['mirrorXY:true,mirrorX:false', [false, true]],
		['mirrorY:false,mirrorXY:true', [true, false]],
		['mirrorXY:false,mirrorY:true', [false, true]],
		['mirrorX:true,mirrorXY:false', [true, false]],
		['mirrorXY:true,mirrorX:false,mirrorY:false', [false, false]],
	]) {
		const binary = compile(source(options));
		assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION, 'Mirror options use the frozen board policy');
		const metadata = inspect(binary)[0].application;
		assert.deepEqual([metadata.display.mirrorX, metadata.display.mirrorY], expected, options);
		assert.equal(metadata.display.rotation, 90);
		assert.equal(metadata.display.colorOrder, 'rgb');
		assert.equal(metadata.display.invertColor, true);
		assert.equal(metadata.display.mirrorXY, undefined, 'Shorthand is expanded before encoding');
		assert.deepEqual(metadata.touch, originalTouch, 'LCD overrides do not change touch calibration');
		assert.deepEqual(binary, compile(source(`mirrorX:${expected[0]},mirrorY:${expected[1]}`)));
	}
	const mirrored = source('mirrorXY:true');
	assert.deepEqual(compile(mirrored), compile(mirrored, hosyond, '@uvm'));
	const [before, clicked, reset] = inspect(compile(mirrored), ['click 2', 'reset']);
	assert.equal(before.widgets[1].text, '0');
	assert.equal(clicked.widgets[1].text, '1');
	assert.equal(reset.widgets[1].text, '0', 'Logical input remains independent of panel calibration');
});

test('display mirror overrides preserve rotation geometry and explicit external wiring', () => {
	for (const rotation of [0, 90, 180, 270]) {
		const landscape = rotation === 90 || rotation === 270;
		const metadata = inspect(compile(`const display=createDisplay({width:${landscape ? 320 : 240},height:${landscape ? 240 : 320},
			rotation:${rotation},mirrorX:false,mirrorY:true});render(App,{display});`))[0].application.display;
		assert.deepEqual([metadata.rotation, metadata.mirrorX, metadata.mirrorY], [rotation, false, true]);
	}
	const metadata = inspect(compile(`const bus=spi.open({port:'SPI3',pins:{sck:12,mosi:11,miso:13}});
		const display=createDisplay({driver:'ili9341',width:240,height:320,rotation:0,mirrorY:true,
			connection:{bus,cs:10,dc:46}});render(App,{display});`))[0].application.display;
	assert.deepEqual([metadata.mirrorX, metadata.mirrorY, metadata.colorOrder, metadata.invertColor], [false, true, 'bgr', false]);
	assert.throws(() => compile(`const display=createDisplay({width:240,height:320,rotation:90,mirrorXY:true});render(App,{display});`), /logical dimensions/);
});

test('display mirror options require booleans even when another option would override them', () => {
	for (const key of ['mirrorX', 'mirrorY', 'mirrorXY']) {
		for (const value of [undefined, null, 0, 1, 'true', {}, []])
			assert.throws(() => configureDisplay({ [key]: value }, {}), /must be boolean/);
		assert.throws(() => compile(`const display=createDisplay({${key}:1});render(App,{display});`), /boolean|assignable/);
	}
	assert.throws(() => configureDisplay({ mirrorXY: 1, mirrorX: false, mirrorY: false }, {}), /must be boolean/);
});

test('optional touch calibration roundtrips independently of LCD calibration and preserves default packages', () => {
	const source = orientation => `const touch=createTouch(${orientation});const display=createDisplay({touch});render(App,{display});`;
	const original = compile(source('{}'));
	assert.equal(original.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	for (const options of ['{orientation:{}}', '{orientation:{swapXY:false,mirrorX:false,mirrorY:false}}'])
		assert.deepEqual(compile(source(options)), original, 'Identity calibration preserves the existing package');
	assert.equal(inspect(original)[0].application.touch.orientation, undefined);
	for (let flags = 1; flags < 8; flags++) {
		const orientation = { mirrorX: Boolean(flags & 1), mirrorY: Boolean(flags & 2), swapXY: Boolean(flags & 4) };
		const binary = compile(source(`{orientation:${JSON.stringify(orientation)}}`));
		assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
		assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
		assert.equal(binary.readUInt16LE(6), CURRENT_PACKAGE_VERSION);
		assert.equal(binary[packageSections(binary).touchFlags], flags);
		const application = inspect(binary)[0].application;
		assert.deepEqual(application.touch.orientation, orientation);
		assert.equal(application.display.mirrorX, true, 'LCD calibration stays independent');
		assert.equal(application.display.rotation, 90);
	}
	const mirrored = source('{orientation:{mirrorY:true}}');
	assert.deepEqual(compile(mirrored), compile(mirrored, hosyond, '@uvm'), 'Legacy SDK alias shares the same binding');
	const [before, clicked, reset] = inspect(compile(mirrored), ['click 2', 'reset']);
	assert.equal(before.widgets[1].text, '0');
	assert.equal(clicked.widgets[1].text, '1');
	assert.equal(reset.widgets[1].text, '0', 'Logical simulator commands do not apply physical calibration');
});

test('touch calibration rejects invalid types and unavailable physical sensors', () => {
	for (const orientation of ['{mirrorX:1}', '{mirrorY:"yes"}', '{swapXY:null}', '{flipX:true}'])
		assert.throws(() => compile(`const touch=createTouch({orientation:${orientation}});const display=createDisplay({touch});render(App,{display});`),
			/orientation|boolean|property|assignable|null/i);
	for (const driver of ['virtual', 'none'])
		assert.throws(() => compile(`const touch=createTouch({driver:'${driver}',orientation:{mirrorX:true}});const display=createDisplay({touch});render(App,{display});`, 'desktop'),
			/orientation|physical|property|assignable/i);
});

function compileDisplayQueries(options = '{touch}', target = hosyond, scope = '@silicts') {
	return compileSource(`import {render} from '${scope}/ui';import {display} from './display';
		import {App} from './app';render(App,{display});`, {
		fileName: join(temporary, 'main.ts'), target,
		files: {
			'display.ts': `import {createDisplay} from '${scope}/display';import {createTouch} from '${scope}/touch';
				const touch=createTouch();export const display=createDisplay(${options});export const width=display.getWidth();`,
			'layout.ts': `import {display} from './display';
				export function dimensions(){return display.getWidth()+'x'+display.getHeight();}`,
			'app.tsx': `import {View,Text,Button,state} from '${scope}/ui';import {target} from '${scope}/target';
				import {display as panel,width} from './display';import {dimensions} from './layout';
				export function App(){const measured=state(0);return <View style={{width:panel.getWidth(),height:panel.getHeight()}}>
					<Text>{target.chip}</Text><Text>{dimensions()}</Text><Text>{panel.getRotation()}</Text><Text>{width}</Text>
					<Button onClick={()=>{console.log(panel.getWidth(),panel.getHeight(),panel.getRotation());measured.value=panel.getWidth();}}>Measure</Button>
					<Text>{measured.value}</Text></View>;}`,
		},
	});
}

test('imported display metadata queries are constants in helpers, bindings, styles and callbacks', () => {
	for (const [target, chip, rotation] of [[hosyond, 'esp32s3', 90], [reference, 'esp32s3', 90], ['desktop', 'desktop', 0]]) {
		const binary = compileDisplayQueries('{touch}', target);
		assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION, 'Metadata getters add no package version requirement');
		assert.deepEqual(binary, compileDisplayQueries('{touch}', target, '@uvm'));
		const metadata = inspect(binary)[0];
		assert.deepEqual(metadata.nativeImports, [], 'Metadata getters require no runtime native binding');
		const [initial, clicked] = inspect(binary, ['click 5']);
		assert.equal(initial.faulted, false);
		assert.deepEqual(initial.widgets[0].style, { width: 320, height: 240 });
		assert.deepEqual(initial.widgets.slice(1, 5).map(widget => widget.text), [chip, '320x240', String(rotation), '320']);
		assert.deepEqual(clicked.logs, [`320 240 ${rotation}`]);
		assert.equal(clicked.widgets[6].text, '320');
		assert.equal(metadata.application.display.rotation, rotation);
	}
});

test('display metadata queries use resolved explicit geometry including zero rotation', () => {
	for (const [options, target, expected] of [
		['{width:240,height:320,rotation:0,touch}', hosyond, [240, 320, 0]],
		['{width:320,height:240,rotation:270,touch}', hosyond, [320, 240, 270]],
		['{width:640,height:480,rotation:180,touch}', 'desktop', [640, 480, 180]],
	]) {
		const binary = compileDisplayQueries(options, target);
		const metadata = inspect(binary)[0].application.display;
		const [initial, clicked] = inspect(binary, ['click 5']);
		assert.deepEqual([metadata.width, metadata.height, metadata.rotation], expected);
		assert.deepEqual(initial.widgets[0].style, { width: expected[0], height: expected[1] });
		assert.equal(initial.widgets[2].text, `${expected[0]}x${expected[1]}`);
		assert.equal(initial.widgets[3].text, String(expected[2]));
		assert.deepEqual(clicked.logs, [expected.join(' ')]);
	}
});

test('display metadata queries reject forged handles and invalid argument forms', () => {
	for (const call of [
		`// @ts-expect-error: validate the trusted accessor's arity too.\nconsole.log(display.getWidth(1));`,
		`// @ts-expect-error: getters do not accept type arguments.\nconsole.log(display.getHeight<int>());`,
		`console.log(display.getRotation?.());`,
	]) assert.throws(() => compile(`const display=createDisplay();${call}render(App,{display});`), /argument|generic|optional|configuration|accessor|runtime handle/i);
	assert.throws(() => compile(`import type {Display} from '@silicts/display';
		const fake={} as Display;console.log(fake.getWidth());const display=createDisplay();render(App,{display});`), /resource handle|opaque|assertion|statically declared/i);
	const ordinary = compile(`const dimensions={getWidth:()=>17};console.log(dimensions.getWidth());
		const display=createDisplay();render(App,{display});`);
	assert.deepEqual(inspect(ordinary, [])[0].logs, ['17'], 'Matching method text on an ordinary object is not an SDK capability');
});

test('display queries preserve external wiring validation and cannot borrow board geometry', () => {
	for (const setup of [
		`const bus=i2c.open({port:'I2C1',pins:{sda:2,scl:14}});const display=createDisplay({driver:'ssd1306',connection:{bus,address:60}});`,
		`const bus=spi.open({port:'SPI3',pins:{sck:12,mosi:11,miso:13}});const display=createDisplay({driver:'ili9341',connection:{bus,cs:10,dc:46}});`,
	]) assert.throws(() => compile(`${setup}console.log(display.getWidth());render(App,{display});`), /Display width has no applicable board default/);
	const explicit = compile(`const bus=i2c.open({port:'I2C1',pins:{sda:2,scl:14}});
		const display=createDisplay({driver:'ssd1306',width:128,height:64,rotation:0,connection:{bus,address:60}});
		console.log(display.getWidth(),display.getHeight(),display.getRotation());render(App,{display});`);
	assert.deepEqual(inspect(explicit, [])[0].logs, ['128 64 0']);
});

test('omitted options resolve board geometry and touch identically to explicit options', () => {
	for (const [target, driver, rotation, touchDriver] of [
		[hosyond, 'ili9341', 90, 'ft6336g'], [reference, 'st7789', 90, null], ['desktop', 'virtual', 0, 'virtual'],
	]) {
		const binary = compile(`const touch=createTouch();const display=createDisplay({touch});render(App,{display});`, target);
		const explicit = compile(`const touch=createTouch({});const display=createDisplay({driver:'${driver}',width:320,height:240,rotation:${rotation},touch});render(App,{display});`, target);
		assert.deepEqual(binary, explicit, `${target} defaults produce the same package bytes`);
		assert.deepEqual(compile(`const display=createDisplay({touch:createTouch()});render(App,{display});`, target), binary);
		assert.deepEqual(compile(`const touch=createTouch();const display=createDisplay({touch});render(App,{display});`, target, '@uvm'), binary);
		const metadata = inspect(binary)[0].application;
		assert.equal(metadata.display.driver, driver);
		assert.equal(metadata.display.width, 320);
		assert.equal(metadata.display.height, 240);
		assert.equal(metadata.display.rotation, rotation);
		assert.equal(metadata.touch?.driver ?? null, touchDriver);
		const displayOnly = compile(`const display=createDisplay();render(App,{display});`, target);
		assert.deepEqual(displayOnly, compile(`const display=createDisplay({driver:'${driver}',width:320,height:240,rotation:${rotation}});render(App,{display});`, target));
		assert.equal(inspect(displayOnly)[0].application.touch, null, 'A default display never creates touch implicitly');
	}
});

test('board geometry fills individual omissions while explicit dimensions and rotation win', () => {
	for (const [options, expected] of [
		['{width:640}', [640, 240, 0]], ['{height:480}', [320, 480, 0]],
		['{width:640,height:480,rotation:270}', [640, 480, 270]],
	]) {
		const display = inspect(compile(`const display=createDisplay(${options});render(App,{display});`, 'desktop'))[0].application.display;
		assert.deepEqual([display.width, display.height, display.rotation], expected);
	}
	const portrait = inspect(compile(`const display=createDisplay({width:240,height:320,rotation:0});render(App,{display});`))[0].application.display;
	assert.deepEqual([portrait.width, portrait.height, portrait.rotation], [240, 320, 0]);
	assert.equal(inspect(compile(`const display=createDisplay({rotation:270});render(App,{display});`))[0].application.display.rotation, 270);
	assert.throws(() => compile(`const display=createDisplay({width:240,height:320});render(App,{display});`), /logical dimensions/);
	assert.throws(() => compile(`const display=createDisplay({rotation:0});render(App,{display});`), /logical dimensions/);
	for (const dimension of ['width', 'height']) for (const invalid of [null, 0, -1, 1.5, NaN]) {
		assert.throws(() => validateHardwareConfig({ target: hosyond, touch: null,
			display: { rotation: undefined, [dimension]: invalid } }), /Display (width|height).*integer/);
	}
});

test('alternate drivers and external wiring cannot inherit onboard geometry', () => {
	const oled = `const bus=i2c.open({port:'I2C1',pins:{sda:2,scl:14}});`;
	assert.throws(() => compile(`${oled}const display=createDisplay({driver:'ssd1306',connection:{bus,address:60}});render(App,{display});`), /Display width has no applicable board default/);
	assert.throws(() => compile(`${oled}const display=createDisplay({driver:'ssd1306',width:128,connection:{bus,address:60}});render(App,{display});`), /Display height has no applicable board default/);
	const explicit = inspect(compile(`${oled}const display=createDisplay({driver:'ssd1306',width:128,height:64,rotation:0,connection:{bus,address:60}});render(App,{display});`))[0].application.display;
	assert.deepEqual([explicit.width, explicit.height, explicit.rotation], [128, 64, 0]);
	assert.equal(explicit.mirrorX, false); assert.equal(explicit.invertColor, false);
	const external = `const bus=spi.open({port:'SPI3',pins:{sck:12,mosi:11,miso:13}});`;
	assert.throws(() => compile(`${external}const display=createDisplay({driver:'ili9341',connection:{bus,cs:10,dc:46}});render(App,{display});`), /Display width has no applicable board default/);
	const wired = inspect(compile(`${external}const display=createDisplay({driver:'ili9341',width:240,height:320,rotation:0,connection:{bus,cs:10,dc:46}});render(App,{display});`))[0].application.display;
	assert.equal(wired.mirrorX, false); assert.equal(wired.invertColor, false); assert.equal(wired.colorOrder, 'bgr');
	assert.throws(() => compile(`
		// @ts-expect-error: verify the static binding also requires GPIO options.
		const pin=gpio.output();const display=createDisplay();render(App,{display});`), /Resource setup requires exactly one static options object/);
});

test('missing board geometry is diagnosed and omitted rotations take the board default', () => {
	assert.throws(() => resolveDisplayDefaults({ driver: 'virtual', rotation: undefined }, undefined, 'no-display-board'), /Display width.*no-display-board.*specify width/);
	assert.throws(() => resolveDisplayDefaults({ driver: 'virtual', rotation: undefined }, { width: 320 }, 'partial-board'), /Display height.*partial-board.*specify height/);
	const nested = { width: 320, height: 240, orientation: { rotation: 270, mirrorX: true } };
	const source = { driver: 'ili9341', rotation: undefined };
	resolveDisplayDefaults(source, nested, 'nested-board');
	assert.deepEqual([source.width, source.height], [320, 240]);
	assert.equal(resolveDisplayOrientation(source, nested.orientation).rotation, 270);
	const direct = { driver: 'ili9341', rotation: undefined };
	resolveDisplayDefaults(direct, { ...nested, rotation: 90 }, 'direct-board');
	assert.equal(resolveDisplayOrientation(direct, nested.orientation).rotation, 90);
	const overridden = { driver: 'ili9341', width: 240, height: 320, rotation: 0 };
	resolveDisplayDefaults(overridden, { ...nested, rotation: 90 }, 'direct-board');
	assert.equal(resolveDisplayOrientation(overridden, nested.orientation).rotation, 0);
	const omitted = { driver: 'ili9341', width: 320, height: 240 };
	resolveDisplayDefaults(omitted, { ...nested, rotation: 90 }, 'direct-board');
	assert.equal(omitted.rotation, 90);
	const metadata = display => validateHardwareConfig({ target: hosyond, display }).display;
	assert.deepEqual(metadata({ driver: 'ili9341', width: 320, height: 240 }), metadata({ driver: 'ili9341', width: 320, height: 240, rotation: undefined }));
	assert.throws(() => metadata({ driver: 'ili9341', width: 240, height: 320 }), /logical dimensions/);
});

test('display owns touch and rotation while legacy render attachment stays compatible', () => {
	const setup = `const touch=createTouch({});const display=createDisplay({width:320,height:240,rotation:90,touch});render(App,{display});`;
	const binary = compile(setup);
	const metadata = inspect(binary)[0].application;
	assert.equal(metadata.display.rotation, 90);
	assert.equal(metadata.display.mirrorX, true);
	assert.equal(metadata.display.mirrorY, false);
	assert.equal(metadata.display.colorOrder, 'rgb');
	assert.equal(metadata.display.invertColor, true);
	assert.equal(metadata.touch.driver, 'ft6336g');
	assert.deepEqual(compile(setup, hosyond, '@uvm'), binary);
	assert.deepEqual(compile(`const display=createDisplay({width:320,height:240,rotation:90,touch:createTouch({})});render(App,{display});`), binary,
		'Nested static resources use the same binding declarations');
	const compatibility = inspect(compile(`const touch=createTouch({});const display=createDisplay({width:320,height:240,rotation:90});render(App,{display,touch});`))[0].application;
	assert.deepEqual(compatibility, metadata);
	assert.throws(() => compile(`const touch=createTouch({});const display=createDisplay({width:320,height:240,rotation:90,touch});render(App,{display,touch});`), /already attached/);
	assert.throws(() => compile(`const display=createDisplay({width:320,height:240,touch:{} as any});render(App,{display});`), /touch.*created touch controller|assertion/i);
});

test('rotation roundtrips all orientations and rejects inconsistent logical dimensions', () => {
	for (const rotation of [0, 90, 180, 270]) {
		const landscape = rotation === 90 || rotation === 270;
		const metadata = inspect(compile(`const touch=createTouch({});const display=createDisplay({width:${landscape ? 320 : 240},height:${landscape ? 240 : 320},rotation:${rotation},touch});render(App,{display});`))[0].application;
		assert.equal(metadata.display.rotation, rotation);
		assert.equal(metadata.touch.driver, 'ft6336g');
	}
	assert.throws(() => compile(`const display=createDisplay({width:320,height:240,rotation:180});render(App,{display});`), /logical dimensions/);
	assert.throws(() => compile(`const display=createDisplay({width:240,height:320,rotation:90});render(App,{display});`), /logical dimensions/);
	assert.throws(() => compile(`const display=createDisplay({width:240,height:320,rotation:45});render(App,{display});`), /45|rotation/);
	for (const rotation of [null, -90, 45, 360, NaN]) assert.throws(() => validateHardwareConfig({ target: hosyond,
		display: { width: 240, height: 320, rotation }, touch: null }), /rotation/);
	const plain = inspect(compile(`const display=createDisplay({width:320,height:240});render(App,{display});`))[0].application;
	assert.equal(plain.display.rotation, 90);
	assert.equal(plain.touch, null, 'Rotation does not implicitly enable touch');
	const virtual = inspect(compile(`const display=createDisplay({width:480,height:320,rotation:270});render(App,{display});`, 'desktop'))[0].application;
	assert.equal(virtual.display.rotation, 270);
	assert.equal(virtual.display.mirrorX, false);
	assert.equal(virtual.display.invertColor, false);
});

test('Hosyond calibration stays with onboard display wiring', () => {
	const metadata = validateHardwareConfig({ target: hosyond, touch: null,
		buses: [{ kind: 'spi', port: 2, pins: { sck: 12, mosi: 11 }, frequencyHz: 0 }],
		display: { driver: 'ili9341', width: 320, height: 240, rotation: 90,
			connection: { kind: 'spi', bus: 0, cs: 10, dc: 46 } } });
	assert.equal(metadata.display.mirrorX, false, 'Custom wiring does not inherit the onboard panel calibration');
	assert.equal(metadata.display.invertColor, false);
	assert.equal(metadata.display.colorOrder, 'bgr');
});

test('board-selected display and touch compile to explicit frozen hardware', () => {
	const binary = compile(defaults);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	const hardware = inspect(binary)[0].application;
	assert.equal(hardware.display.driver, 'ili9341');
	assert.deepEqual(hardware.touch, { driver: 'ft6336g', connection: { kind: 'i2c', bus: 1, address: 56, reset: 18, interrupt: 17 } });
	assert.deepEqual(hardware.buses[1], { kind: 'i2c', port: 0, pins: { sda: 16, scl: 15 }, frequencyHz: 400000 });
	assert.deepEqual(compile(defaults, hosyond, '@uvm'), binary, 'Brand aliases retain exact source identity');
});

test('desktop selects virtual drivers and reference board keeps touch inactive', () => {
	const desktop = inspect(compile(defaults, 'desktop'))[0].application;
	assert.equal(desktop.display.driver, 'virtual');
	assert.deepEqual(desktop.touch, { driver: 'virtual', connection: null });
	const hardware = inspect(compile(defaults, reference))[0].application;
	assert.equal(hardware.display.driver, 'st7789'); assert.equal(hardware.touch, null);
	const replies = inspect(compile(defaults, reference), ['click 2']);
	assert.equal(replies[1].faulted, false, 'Simulator click injection remains available without a physical controller');
	assert.equal(replies[1].widgets[1].text, '1');
});

test('display-only and explicit none free Hosyond touch pins and I2C controller', () => {
	for (const input of ['', `const touch=createTouch({driver:'none'});`]) {
		const binary = compile(`const display=createDisplay({width:240,height:320,rotation:0});
			const sensor=i2c.open({port:'I2C0',pins:{sda:2,scl:14}});
			const reset=gpio.output({pin:18});${input}render(App,{display${input ? ',touch' : ''}});`);
		const hardware = inspect(binary)[0].application;
		assert.equal(hardware.touch, null); assert.equal(hardware.gpios[0].pin, 18);
		assert.deepEqual(hardware.buses[0].pins, { sda: 2, scl: 14 });
	}
});

test('default touch reuses matching I2C bus and external wiring stays explicit', () => {
	const existing = inspect(compile(`const sensor=i2c.open({port:'I2C0',pins:{sda:16,scl:15},frequencyHz:100000});${defaults}`))[0].application;
	assert.equal(existing.touch.connection.bus, 0); assert.equal(existing.buses.length, 2);
	assert.equal(existing.buses[0].frequencyHz, 100000);
	const custom = inspect(compile(`const display=createDisplay({width:320,height:240});
		const bus=i2c.open({port:'I2C1',pins:{sda:4,scl:5}});
		const touch=createTouch({driver:'ft6336g',connection:{bus,reset:6,interrupt:15}});render(App,{display,touch});`, reference))[0].application;
	assert.deepEqual(custom.touch.connection, { kind: 'i2c', bus: 0, address: 56, reset: 6, interrupt: 15 });
});

test('touch resource identity, ownership, geometry, transport, and defaults are checked', () => {
	const display = 'const display=createDisplay({width:240,height:320,rotation:0});';
	assert.throws(() => compile(`${display}const touch=createTouch({});render(App,{display});`), /created touch controller must be used/);
	assert.throws(() => compile(`${display}const a=createTouch({});const b=createTouch({});render(App,{display,touch:a});`), /Only one application touch/);
	assert.throws(() => compile(`${display}render(App,{display,touch:display});`), /Touch|__touch/);
	assert.throws(() => compile(`${display}const touch=createTouch({driver:'virtual'});render(App,{display,touch});`), /Virtual touch requires/);
	assert.throws(() => compile(`${display}const touch=createTouch({driver:'ft6336g'});render(App,{display,touch});`, reference), /requires an explicit connection/);
	assert.throws(() => compile(`const pin=gpio.output({pin:18});${defaults}`), /Touch reset.*conflicts/);
	assert.throws(() => compile(`const bus=i2c.open({port:'I2C0',pins:{sda:2,scl:14}});${defaults}`), /Default touch wiring conflicts/);
	const application = { target: hosyond, display: { width: 240, height: 320, rotation: 0 }, touch: {} };
	assert.throws(() => validateHardwareConfig({ ...application, touch: { driver: 'unknown' } }), /Unsupported touch driver/);
	const physical = { driver: 'ft6336g', connection: { kind: 'i2c', bus: 0, address: 56 } };
	const buses = [{ kind: 'i2c', port: 0, pins: { sda: 16, scl: 15 }, frequencyHz: 1000000 }];
	assert.throws(() => validateHardwareConfig({ ...application, buses, touch: physical }), /up to 400000/);
	assert.throws(() => validateHardwareConfig({ ...application, buses: [{ ...buses[0], frequencyHz: 400000 }],
		touch: { ...physical, connection: { ...physical.connection, address: 57 } } }), /address 0x38/);
});
