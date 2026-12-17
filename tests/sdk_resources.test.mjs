// uVM SDK resource metadata and source-module integration tests.
// Project license not yet selected. Applications are compiled, never evaluated.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const target = 'uvm-esp32s3-reference';
const component = `import {View} from '@uvm/ui';export function Screen(){return <View/>;}`;
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'sdk-resources-test-')); });
after(() => {
	if (temporary) {
		assert.equal(dirname(resolve(temporary)), output);
		rmSync(temporary, { recursive: true, force: true });
	}
});
function compile(source, files = {}, options = {}) {
	return compileSource(source, { fileName: join(temporary, 'main.ts'), target, files, ...options });
}
function execute(binary, commands = [], inspect = false) {
	const file = join(temporary, `${sequence++}.uvm`);
	writeFileSync(file, binary);
	const result = spawnSync(runtime, [file, ...(inspect ? ['--inspect'] : [])], {
		cwd: root, encoding: 'latin1', timeout: 10000, windowsHide: true,
		input: Buffer.from([...commands, 'quit', ''].join('\n')), maxBuffer: 4 * 1024 * 1024,
	});
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return decodeReplies(runtime, file, result.stdout);
}

test('SDK constructor aliases and named reexports preserve existing package bytes and UART callbacks', () => {
	const setup = `
		const bus=spi.open({port:'SPI2',pins:{sck:12,mosi:11}});
		const sensor=i2c.open({port:'I2C0',pins:{sda:4,scl:5}});
		const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});
		const display=createDisplay({driver:'st7789',width:320,height:240,connection:{bus,cs:10,dc:9,reset:8}});
		serial.write('ready');serial.onData(buffer=>{serial.write(buffer);console.log(buffer.length);});
		render(Screen,{display});`;
	const ui = `import {render} from '@uvm/ui';import {Screen} from './screen';`;
	const original = compile(`import {spi,i2c,uart} from '@uvm/hardware';import {createDisplay} from '@uvm/display';${ui}${setup}`, { 'screen.tsx': component });
	const aliased = compile(`import {spiAlias as spi,i2cAlias as i2c,uartAlias as uart,displayAlias as createDisplay} from './exports';${ui}${setup}`, {
		'screen.tsx': component,
		'exports.ts': `export {spi as spiAlias,i2c as i2cAlias,uart as uartAlias} from '@uvm/hardware';export {createDisplay as displayAlias} from '@uvm/display';`,
	});
	assert.deepEqual(aliased, original);
	assert.equal(original.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const replies = execute(aliased, ['serial 1 00ff80c3a9', 'reset']);
	assert.deepEqual(replies[0].application.buses, [
		{ kind: 'spi', port: 2, pins: { sck: 12, mosi: 11, miso: null }, frequencyHz: 0 },
		{ kind: 'i2c', port: 0, pins: { sda: 4, scl: 5 }, frequencyHz: 400000 },
	]);
	assert.equal(replies[0].application.display.connection.bus, 0);
	assert.equal(replies[0].application.uarts[0].baudRate, 115200);
	assert.deepEqual(replies[1].serialTx, [{ port: 1, data: '00ff80c3a9' }]);
	assert.deepEqual(replies[1].logs, ['5']);
	assert.deepEqual(replies[2].serialTx, replies[0].serialTx);
});

test('source constructor namespaces configure an I2C display and independent legacy UART', () => {
	const binary = compile(`import {setup} from './setup';import {render} from '@uvm/ui';import {Screen} from './screen';
		const bus=setup.i2c({port:'I2C0',pins:{sda:4,scl:5}});
		const wiring={bus};
		const display=setup.display({driver:'ssd1306',width:128,height:64,connection:{bus:wiring.bus,address:0x3c}});
		const serial=setup.uart({port:'UART2',pins:{tx:17,rx:18}});
		const alias=serial;
		alias.onReadable(()=>{const byte=serial.read();if(byte!==null)alias.write(byte);});
		render(Screen,{display});`, {
		'screen.tsx': component,
		'setup.ts': `import {openI2c,openUart} from '@uvm/hardware';import {createDisplay} from '@uvm/display';
			export const setup={i2c:openI2c,uart:openUart,display:createDisplay};`,
	});
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const replies = execute(binary, ['serial 2 ff']);
	assert.deepEqual(replies[0].application.display.connection, { kind: 'i2c', bus: 0, address: 60, reset: null });
	assert.deepEqual(replies[1].serialTx, [{ port: 2, data: 'ff' }]);
	assert.equal(replies[1].serial[0].rxPending, 0);
});

test('changing only SDK configure defaults changes emitted metadata without a compiler edit', async () => {
	const source = `import {i2c,uart} from '@uvm/hardware';
		const bus=i2c.open({port:'I2C0',pins:{sda:4,scl:5}});
		const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});serial.write('ready');`;
	const current = compile(source);
	async function isolated(name, modify) {
		const directory = join(temporary, name);
		mkdirSync(directory);
		for (const sourceDirectory of ['compiler', 'sdk', 'hardware'])
			cpSync(join(root, sourceDirectory), join(directory, sourceDirectory), { recursive: true });
		if (modify) {
			for (const [path, previous, replacement] of [
				['sdk/hardware/i2c/bindings.mjs', 'frequencyHz: value.frequencyHz ?? 400000', 'frequencyHz: value.frequencyHz ?? 100000'],
				['sdk/hardware/uart/bindings.mjs', 'baudRate: value.baudRate ?? 115200', 'baudRate: value.baudRate ?? 57600'],
			]) {
				const file = join(directory, path), original = readFileSync(file, 'utf8');
				assert.equal(original.split(previous).length, 2, `Expected exactly one SDK default in ${path}`);
				writeFileSync(file, original.replace(previous, replacement));
			}
		}
		const copied = await import(pathToFileURL(join(directory, 'compiler/index.mjs')).href);
		return copied.compileSource(source, { fileName: join(directory, 'main.ts'), target });
	}
	const unchanged = await isolated('unchanged-sdk', false);
	assert.deepEqual(unchanged, current);
	const modified = await isolated('modified-sdk', true);
	assert.notDeepEqual(modified, current);
	assert.equal(modified.toString('ascii', 0, 4), current.toString('ascii', 0, 4));
	const before = execute(current, [], true)[0].application;
	const after = execute(modified, [], true)[0].application;
	assert.equal(before.buses[0].frequencyHz, 400000);
	assert.equal(before.uarts[0].baudRate, 115200);
	assert.equal(after.buses[0].frequencyHz, 100000);
	assert.equal(after.uarts[0].baudRate, 57600);
	const result = execute(modified)[0];
	assert.equal(result.faulted, false);
	assert.deepEqual(result.serialTx, [{ port: 1, data: Buffer.from('ready').toString('hex') }]);
});

// A virtual application file cannot change an SDK contract. Use an isolated
// SDK to test handle enforcement independently of the public type declaration.
async function compilerWithSpiTypes(name, types) {
	const directory = join(temporary, name);
	mkdirSync(directory);
	for (const sourceDirectory of ['compiler', 'sdk', 'hardware'])
		cpSync(join(root, sourceDirectory), join(directory, sourceDirectory), { recursive: true });
	writeFileSync(join(directory, 'sdk/hardware/types.ts'), types);
	const copied = await import(pathToFileURL(join(directory, 'compiler/index.mjs')).href);
	return (source, files = {}) => copied.compileSource(source, { fileName: join(directory, 'main.ts'), files, target });
}

test('resource identity cannot be forged by a structurally matching SDK bus type', async () => {
	const typesPath = join(root, 'sdk/hardware/types.ts');
	const types = readFileSync(typesPath, 'utf8');
	const weakened = types.replace(/export interface SpiBus\s*\{[^}]*\}/,
		`export interface SpiBus { readonly resource:'bus';readonly index:number;readonly kind:'spi' }`);
	assert.notEqual(weakened, types);
	const files = { 'screen.tsx': component };
	const program = bus => `import {spi,type SpiBus} from '@uvm/hardware';import {createDisplay} from '@uvm/display';
		import {render} from '@uvm/ui';import {Screen} from './screen';
		const bus:SpiBus=${bus};
		const display=createDisplay({driver:'st7789',width:320,height:240,connection:{bus,dc:9}});
		render(Screen,{display});`;
	const forged = program("{resource:'bus',index:0,kind:'spi'}");
	assert.throws(() => compile(forged, files), /'resource' does not exist in type 'SpiBus'/);
	assert.throws(() => compile(forged, { ...files, [typesPath]: weakened }), /cannot replace trusted SDK sources/);
	const isolated = await compilerWithSpiTypes('structural-spi', weakened);
	const opened = "spi.open({port:'SPI2',pins:{sck:12,mosi:11}})";
	assert.doesNotThrow(() => compile(program(opened), files));
	const setup = `import {spi,type SpiBus} from '@uvm/hardware';const bus:SpiBus=${opened};`;
	assert.deepEqual(isolated(setup), compile(setup));
	assert.throws(() => isolated(forged, files), /a genuine sdk:spi value is required/);
});

test('SDK method and callback declarations define UART dispatch without compiler name changes', async () => {
	const directory = join(temporary, 'renamed-uart-sdk');
	mkdirSync(directory);
	for (const sourceDirectory of ['compiler', 'sdk', 'hardware'])
		cpSync(join(root, sourceDirectory), join(directory, sourceDirectory), { recursive: true });
	const declarations = join(directory, 'sdk/hardware/types.ts');
	const original = readFileSync(declarations, 'utf8');
	const renamed = original.replace('read(): number | null;', 'receiveByte(): number | null;')
		.replace('write(value: number |', 'send(value: number |')
		.replace('onData(handler:', 'onChunk(handler:').replace('onReadable(handler:', 'onBytes(handler:');
	assert.notEqual(renamed, original);
	writeFileSync(declarations, renamed);
	const bindings = join(directory, 'sdk/hardware/uart/bindings.mjs');
	let metadata = readFileSync(bindings, 'utf8');
	for (const [previous, replacement] of [['read', 'receiveByte'], ['write', 'send'], ['onData', 'onChunk'], ['onReadable', 'onBytes']]) {
		// Read/write have both legacy static and ordinary opaque-handle bindings.
		assert.equal(metadata.split(`member: '${previous}'`).length, ['read', 'write'].includes(previous) ? 3 : 2);
		metadata = metadata.replaceAll(`member: '${previous}'`, `member: '${replacement}'`);
	}
	writeFileSync(bindings, metadata);
	const copied = await import(pathToFileURL(join(directory, 'compiler/index.mjs')).href);
	const binary = copied.compileSource(`import {uart} from '@uvm/hardware';
		const incoming=uart.open({port:'UART1',pins:{tx:17,rx:18}});
		const outgoing=uart.open({port:'UART2',pins:{tx:15,rx:16}});
		incoming.onChunk(buffer=>{outgoing.send(buffer);console.log(buffer.length);});
		outgoing.onBytes(()=>{const byte=outgoing.receiveByte();if(byte!==null)incoming.send(byte);});`, {
		fileName: join(directory, 'main.ts'), target,
	});
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const replies = execute(binary, ['serial 1 00ff80', 'serial 2 42']);
	assert.deepEqual(replies[1].serialTx, [{ port: 2, data: '00ff80' }]);
	assert.deepEqual(replies[1].logs, ['3']);
	assert.deepEqual(replies[2].serialTx, [{ port: 1, data: '42' }]);
	assert.equal(replies[2].serial[1].rxPending, 0);
});

test('unsupported SDK instruction signatures fail before arguments can be silently dropped', async () => {
	const directory = join(temporary, 'invalid-static-signature');
	mkdirSync(directory);
	for (const sourceDirectory of ['compiler', 'sdk', 'hardware'])
		cpSync(join(root, sourceDirectory), join(directory, sourceDirectory), { recursive: true });
	const declarations = join(directory, 'sdk/hardware/types.ts');
	const original = readFileSync(declarations, 'utf8');
	const updated = original.replace(/write\(value: (number \|[^)]+)\): void;/,
		'write(value: $1, extra: number): void;');
	assert.notEqual(updated, original);
	writeFileSync(declarations, updated);
	const bindings = join(directory, 'sdk/hardware/uart/bindings.mjs');
	const metadata = readFileSync(bindings, 'utf8');
	const updatedMetadata = metadata.replace("parameters: [['number', 'string', 'buffer']]",
		"parameters: [['number', 'string', 'buffer'], ['number']]");
	assert.notEqual(updatedMetadata, metadata);
	writeFileSync(bindings, updatedMetadata);
	const copied = await import(pathToFileURL(join(directory, 'compiler/index.mjs')).href);
	assert.throws(() => copied.compileSource(`import {uart} from '@uvm/hardware';
		const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});
		let count=0;serial.write('ready',count++);console.log(count);`, {
		fileName: join(directory, 'main.ts'), target,
	}), /Invalid SDK static binding write/);
});

test('resource handles do not expose scalar descriptor properties to application code', async () => {
	const typesPath = join(root, 'sdk/hardware/types.ts');
	const types = readFileSync(typesPath, 'utf8');
	const exposed = types.replace(/export interface SpiBus\s*\{[^}]*\}/,
		`export interface SpiBus { readonly __spiBus:unique symbol;readonly index:number;readonly kind:string }`);
	assert.notEqual(exposed, types);
	const isolated = await compilerWithSpiTypes('exposed-spi', exposed);
	for (const property of ['index', 'kind']) {
		const source = `import {spi} from '@uvm/hardware';
			const bus=spi.open({port:'SPI2',pins:{sck:12,mosi:11}});console.log(bus.${property});`;
		assert.throws(() => compile(source), new RegExp(`Property '${property}' does not exist on type 'SpiBus'`));
		assert.throws(() => compile(source, { [typesPath]: exposed }), /cannot replace trusted SDK sources/);
		assert.throws(() => isolated(source), new RegExp(`Unknown static property or target pin alias ${property}`));
	}
});

test('constructor and static UART operations reject optional, dynamic and extracted call forms', () => {
	const serial = `import {uart} from '@uvm/hardware';const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});`;
	for (const source of [
		`import {spi} from '@uvm/hardware';const bus=spi?.open({port:'SPI2',pins:{sck:12,mosi:11}});`,
		`import {uart} from '@uvm/hardware';const serial=uart['open']({port:'UART1',pins:{tx:17,rx:18}});`,
		`import {spi} from '@uvm/hardware';function factory(){console.log('effect');return spi;}const bus=factory().open({port:'SPI2',pins:{sck:12,mosi:11}});`,
		`${serial}serial?.write(1);`,
		`${serial}serial['write'](1);`,
		`${serial}const write=serial.write;write(1);`,
		`${serial}const subscribe=serial.onReadable;subscribe(()=>{});`,
	]) assert.throws(() => compile(source), /unsupported|optional|static|namespace|function|handle|call/i);
});

test('SDK configuration still rejects invalid wiring, controller ownership and dynamic setup', () => {
	const ui = { 'screen.tsx': component };
	for (const [source, diagnostic] of [
		[`import {spi} from '@uvm/hardware';const bus=spi.open({port:'SPI2',pins:{sck:12,mosi:12}});`, /conflict|same|pin/i],
		[`import {i2c} from '@uvm/hardware';const bus=i2c.open({port:'I2C0',pins:{sda:4,scl:5},frequencyHz:0});`, /frequency/i],
		[`import {uart} from '@uvm/hardware';const a=uart.open({port:'UART1',pins:{tx:17,rx:18}});const b=uart.open({port:'UART1',pins:{tx:15,rx:16}});`, /already open|controller/i],
		[`import {uart} from '@uvm/hardware';const serial=uart.open({port:'UART1',pins:{tx:17,rx:18},baudRate:0});`, /baud/i],
		[`import {spi} from '@uvm/hardware';const bus=spi.open({port:'SPI2',pins:{sck:12,mosi:11}});import {createDisplay} from '@uvm/display';const display=createDisplay({driver:'ssd1306',width:128,height:64,connection:{bus,address:60}});`, /assignable|I2cBus|bus|i2c/i],
		[`import {createDisplay} from '@uvm/display';import {render} from '@uvm/ui';import {Screen} from './screen';const display=createDisplay({driver:'st7789',width:0,height:240});render(Screen,{display});`, /width|dimension/i],
		[`import {uart} from '@uvm/hardware';function allocate(){return uart.open({port:'UART1',pins:{tx:17,rx:18}});}allocate();`, /entry top level|resource|static/i],
	]) assert.throws(() => compile(source, ui), diagnostic);
});

test('metadata-resolved UART operations keep callback registration and binding purity restrictions', () => {
	const serial = `import {uart} from '@uvm/hardware';const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});`;
	for (const [body, diagnostic] of [
		[`serial.onData(buffer=>{});serial.onReadable(()=>{});`, /one|combine|already|callback/i],
		[`if(true){serial.onData(buffer=>{});}`, /entry top level/i],
		[`let secret=1;serial.onReadable(()=>{serial.write(secret);});`, /capture|startup local/i],
	]) assert.throws(() => compile(`${serial}${body}`), diagnostic);
	assert.throws(() => compile(`${serial}import {createDisplay} from '@uvm/display';import {View,Text,render} from '@uvm/ui';
		const display=createDisplay({driver:'virtual',width:320,height:240});
		function readByte():number|null{return serial.read();}
		function Screen(){return <View><Text>{readByte()}</Text></View>;}render(Screen,{display});`, {}, {
		fileName: join(temporary, 'main.tsx'), target: 'desktop',
	}), /reactive|binding|pure/i);
});
