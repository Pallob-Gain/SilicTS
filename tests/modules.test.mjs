// uVM executable module, source-function and native-binding integration tests.
// Project license not yet selected. The runtime executes compiled bytecode only.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compileSource, compileFile } from '../compiler/index.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const hardware = `import {gpio,toggle,read,write,type GpioInput,type GpioOutput} from '@uvm/hardware';`;
const uart = `import {uart,type SerialBuffer} from '@uvm/hardware';const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});`;
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'modules-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });

function compile(source, files = {}, options = {}) {
	return compileSource(source, { fileName: join(temporary, 'main.ts'), files, ...options });
}
function execute(binary, commands = [], args = []) {
	const file = join(temporary, `${sequence++}.uvm`);
	writeFileSync(file, binary);
	const result = spawnSync(runtime, [file, ...args], { cwd: root, encoding: 'latin1', timeout: 10000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')), maxBuffer: 4 * 1024 * 1024, windowsHide: true });
	assert.equal(result.error, undefined);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
function healthy(result) {
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => reply.type === 'snapshot' && reply.faulted === false), result.stdout);
}
function inspect(binary) {
	const result = execute(binary, [], ['--inspect']);
	assert.equal(result.status, 0, result.stderr);
	return result.replies[0];
}
function screen(declarations, text, handler = 'count.value++;', files = {}) {
	return compile(`import {View,Text,Button,state,render} from '@uvm/ui';import {createDisplay} from '@uvm/display';
		const count=state(2);${declarations}
		const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View><Text>{${text}}</Text><Button onClick={()=>{${handler}}}>Run</Button></View>;}
		render(Screen,{display});`, files, { fileName: join(temporary, 'main.tsx') });
}

test('ordinary imported functions and named reexports resolve aliases and scalar return types', () => {
	const binary = compile(`import {scale as times,words,empty} from './api';import {numbers} from './math';
		console.log(times(5),numbers.add(2,3),words(true),words(false),empty());`, {
		'math.ts': `export function double(value:number):number{return value*2;}
			export function add(left:number,right:number):number{return left+right;}
			export const numbers={add};
			export function words(value:boolean):string{return value?'yes':'no';}
			export function empty():null{return null;}`,
		'api.ts': `export {double as scale,words,empty} from './math';`,
	});
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const result = execute(binary);
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['10 5 yes no null']);
	const description = inspect(binary);
	assert.ok(description.callables.some(entry => entry.arity === 2));
	assert.ok(description.callables.every(entry => Number.isInteger(entry.function)));
	assert.deepEqual(description.nativeImports, []);
});

test('arguments are copied once in left-to-right order and callee locals do not alias caller registers', () => {
	const result = execute(compile(`
		function first(left:number,right:number):number{return left;}
		function pair(left:number,right:number):number{return left*10+right;}
		function next(value:number):number{console.log('argument',value);return value+1;}
		function mutate(value:number):number{value+=10;return value;}
		let value=7;console.log(first(value,value=9),value);
		let index=0;console.log(pair(index++,index++),index);
		console.log(pair(next(1),next(2)));
		console.log(mutate(value),value);
		function errorFirst(left:Error,right:Error):Error{return left;}
		const original=new Error('first');const replacement=new Error('second');let selected=original;
		const returned=errorFirst(selected,selected=replacement);console.log(returned===original,selected===replacement);`));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['7 9', '1 2', 'argument 1', 'argument 2', '23', '19 9', 'true true']);
});

test('module constants and same-named caller parameters resolve by declaration rather than text', () => {
	const result = execute(compile(`import {readBase} from './logic';
		function combine(base:number):number{let result=readBase();{const base=40;result+=base;}return result+base;}
		console.log(combine(7));`, {
		'logic.ts': `const base=2;export function readBase():number{return base;}`,
	}));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['49']);
});

test('unused helpers are omitted and changing only a local helper source changes packaged behavior', () => {
	const source = `import {compute} from './logic';console.log(compute(4));`;
	const first = compile(source, { 'logic.ts': `export function compute(value:number):number{return value+1;}
		export function unused():void{console.log('UNREACHABLE_MODULE_SENTINEL');}` });
	const second = compile(source, { 'logic.ts': `export function compute(value:number):number{return value*3;}
		export function unused():void{console.log('UNREACHABLE_MODULE_SENTINEL');}` });
	assert.equal(first.includes(Buffer.from('UNREACHABLE_MODULE_SENTINEL')), false);
	assert.equal(second.includes(Buffer.from('UNREACHABLE_MODULE_SENTINEL')), false);
	assert.equal(inspect(first).callables.length, 1);
	assert.notDeepEqual(first, second);
	assert.deepEqual(execute(first).replies[0].logs, ['5']);
	assert.deepEqual(execute(second).replies[0].logs, ['12']);
});

test('SDK toggle is compiled TypeScript and application overlays cannot replace it', () => {
	const sdkPath = join(root, 'sdk/hardware/src/gpio.ts');
	const original = readFileSync(sdkPath, 'utf8');
	const parsed = ts.createSourceFile(sdkPath, original, ts.ScriptTarget.ES2022, true);
	const declaration = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'toggle');
	assert.ok(declaration?.body && ts.isIdentifier(declaration.parameters[0].name));
	const replacement = `{ ${declaration.parameters[0].name.text}.write(false); }`;
	const altered = original.slice(0, declaration.body.getStart(parsed)) + replacement + original.slice(declaration.body.end);
	const source = `${hardware}const led=gpio.output({pin:7,initial:false});toggle(led);console.log(led.read());`;
	const normal = compile(source);
	assert.throws(() => compile(source, { [sdkPath]: altered }), /cannot replace trusted SDK sources/);
	const changed = compile(source.replace('toggle(led);', 'led.write(false);'));
	assert.equal(normal.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.notDeepEqual(normal, changed);
	const before = execute(normal), after = execute(changed);
	healthy(before); healthy(after);
	assert.deepEqual(before.replies[0].logs, ['true']);
	assert.deepEqual(after.replies[0].logs, ['false']);
	assert.equal(before.replies[0].gpio[0].value, true);
	assert.equal(after.replies[0].gpio[0].value, false);
	assert.deepEqual(inspect(normal).nativeImports.toSorted((left, right) => left.name.localeCompare(right.name)), [{ name: 'uvm.gpio.read', version: 1 }, { name: 'uvm.gpio.write', version: 1 }]);
	assert.equal(readFileSync(sdkPath, 'utf8'), original, 'A virtual overlay must never mutate the checked-in SDK');
});

test('ordinary function tables preserve receiver effects while optional resource access is rejected', () => {
	const result=execute(compile(`import {numbers} from './math';
		function factory(){console.log('must execute');return numbers;}
		console.log(factory().add(1,2));`, {
		'math.ts': 'export function add(a:number,b:number):number{return a+b;}export const numbers={add};',
	}));
	healthy(result);assert.deepEqual(result.replies[0].logs,['must execute','3']);
	assert.throws(() => compile(`import {gpio} from '@uvm/hardware';gpio?.output({pin:7});`), /optional|unsupported/i);
	const computed=execute(compile(`import {numbers} from './math';console.log('start');`, {
		'math.ts': `function key():'add'{console.log('must not skip');return 'add';}
			function add(){return 2;}export const numbers={[key()]:add};`,
	}));
	healthy(computed);assert.deepEqual(computed.replies[0].logs,['must not skip','start']);
});

test('GPIO handles cross helper parameters and returns while SDK namespace calls use confirmed pin values', () => {
	const binary = compile(`${hardware}import {choose,copy} from './pins';
		const button=gpio.input({pin:6,pull:'up'});const led=gpio.output({pin:7,initial:false});
		const alias=choose(led);copy(button,alias);console.log(read(alias),alias===led);
		gpio.toggle(alias);console.log(gpio.read(led));write(alias,true);console.log(led.read());`, {
		'pins.ts': `import {read,write,type GpioInput,type GpioOutput} from '@uvm/hardware';
			export function choose(pin:GpioOutput):GpioOutput{return pin;}
			export function copy(input:GpioInput,output:GpioOutput):void{write(output,read(input));}`,
	});
	const result = execute(binary, ['dispose', 'reset']);
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['true true', 'false', 'true']);
	assert.deepEqual(result.replies[1].gpio, []);
	assert.deepEqual(result.replies[2].logs, result.replies[0].logs);
	assert.deepEqual(result.replies[2].gpio, result.replies[0].gpio);
});

test('pure imported helpers support local loops and preserve reactive state batching across calls', () => {
	const binary = screen(`import {label} from './logic';`, 'label(count.value)', 'count.value++;count.value++;', {
		'logic.ts': `function doubled(value:number):number{let result=0;let index=0;while(index<value){result+=2;index++;}return result;}
			export function label(value:number):string{return 'Value '+doubled(value);}`,
	});
	const result = execute(binary, ['click 2', 'click 2', 'reset']);
	healthy(result);
	assert.deepEqual(result.replies.map(reply => reply.widgets[1].text), ['Value 4', 'Value 8', 'Value 12', 'Value 4']);
	for (const reply of result.replies.slice(1, 3)) {
		assert.equal(reply.metrics.bindingsEvaluated, 1);
		assert.equal(reply.updates.length, 1);
		assert.equal(reply.updates[0].id, 1);
	}
	assert.deepEqual(result.replies[3].states, result.replies[0].states);
});

test('reactive bindings reject transitive logging, hardware, state writes and exception effects', () => {
	for (const [setup, effect] of [
		['', `console.log(value);return value;`],
		['', `console.error(value);return value;`],
		['', `count.value++;return value;`],
		[`${hardware}const pin=gpio.input({pin:6});`, `return pin.read()?value:0;`],
		[`${hardware}const pin=gpio.output({pin:7});`, `toggle(pin);return value;`],
		['', `if(value<0)throw new Error('negative');return value;`],
		['', `const error=new Error('allocation');return value;`],
	]) {
		assert.throws(() => screen(`${setup}function effect(value:number):number{${effect}}
			function middle(value:number):number{return effect(value);}`, 'middle(count.value)'), /Reactive bindings.*(helper|hardware|logging|state|exception)/i, effect);
	}
	assert.throws(() => screen(`${hardware}const pin=gpio.input({pin:6});function ignore(pin:GpioInput):number{return 1;}`,
		'ignore(pin)'), /Reactive bindings.*(helper|hardware|handle)/i);
});

test('state reads inside nested helpers retain only the active reactive dependencies', () => {
	const binary = compile(`import {View,Text,Button,state,render} from '@uvm/ui';import {createDisplay} from '@uvm/display';
		const left=state(2);const right=state(10);const first=state(true);
		function current():number{if(first.value)return left.value;return right.value;}
		function label():string{return 'Value '+current();}
		const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View><Text>{label()}</Text><Button onClick={()=>left.value++}>Left</Button>
			<Button onClick={()=>first.value=!first.value}>Switch</Button><Button onClick={()=>right.value++}>Right</Button></View>;}
		render(Screen,{display});`, {}, { fileName: join(temporary, 'main.tsx') });
	const result = execute(binary, ['click 2', 'click 3', 'click 2', 'click 4']);
	healthy(result);
	assert.deepEqual(result.replies.map(reply => reply.widgets[1].text), ['Value 2', 'Value 3', 'Value 10', 'Value 10', 'Value 11']);
	assert.equal(result.replies[3].metrics.bindingsEvaluated, 0);
	assert.deepEqual(result.replies[3].updates, []);
	assert.equal(result.replies[4].metrics.bindingsEvaluated, 1);
});

test('cross-call exceptions preserve identity and run callee then caller finalizers', () => {
	const binary = compile(`import {bridge,early,replaced} from './logic';const original=new Error('deep');
		try{bridge(original);}catch(error){console.log(error===original);if(error instanceof Error)console.error(error.message);}
		finally{console.log('caller cleanup');}
		console.log('returned',early(2),replaced());`, {
		'logic.ts': `function leaf(error:Error):number{console.log('leaf');throw error;}
			export function bridge(error:Error):number{try{return leaf(error);}finally{console.log('bridge cleanup');}}
			export function early(value:number):number{try{return value++;}finally{value+=10;console.log('return cleanup',value);}}
			export function replaced():number{try{throw new Error('discarded');}finally{return 7;}}`,
	});
	const result = execute(binary, ['reset']);
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['leaf', 'bridge cleanup', 'true', 'deep', 'caller cleanup', 'return cleanup 13', 'returned 2 7']);
	assert.deepEqual(result.replies[0].logLevels, ['log', 'log', 'log', 'error', 'log', 'log', 'log']);
	assert.deepEqual(result.replies[1].logs, result.replies[0].logs);
});

test('recursive helpers share call-depth and instruction budgets and fatal traps bypass cleanup', () => {
	const functions = `function factorial(value:number):number{if(value<=1)return 1;return value*factorial(value-1);}
		function even(value:number):boolean{if(value===0)return true;return odd(value-1);}
		function odd(value:number):boolean{if(value===0)return false;return even(value-1);}`;
	const ordinary = execute(compile(`${functions}console.log(factorial(5),even(8),odd(9));`));
	healthy(ordinary); assert.deepEqual(ordinary.replies[0].logs, ['120 true true']);
	const countdown = `function descend(value:number):number{if(value===0)return 0;return descend(value-1);}`;
	healthy(execute(compile(`${countdown}console.log(descend(30));`)));
	const depth = execute(compile(`${countdown}try{descend(31);}finally{console.log('must not run');}`));
	assert.equal(depth.status, 1); assert.equal(depth.replies[0].failure.kind, 'runtime');
	assert.match(depth.replies[0].failure.message, /call.*depth|stack|frame/i);
	assert.deepEqual(depth.replies[0].logs, []);
	const recursive = execute(compile(`function again():number{try{return again();}finally{console.log('must not run');}}again();`));
	assert.equal(recursive.status, 1); assert.equal(recursive.replies[0].failure.kind, 'runtime');
	assert.match(recursive.replies[0].failure.message, /call.*depth|stack|frame/i);
	assert.deepEqual(recursive.replies[0].logs, []);
	const budget = execute(compile(`function work(value:number):number{let sum=0;while(value>0){sum+=value;value--;}return sum;}
		try{let index=0;while(index<100){work(10);index++;}}finally{console.log('must not run');}`), [], ['--budget', '100']);
	assert.equal(budget.status, 1); assert.equal(budget.replies[0].failure.kind, 'runtime');
	assert.match(budget.replies[0].failure.message, /budget/); assert.deepEqual(budget.replies[0].logs, []);
});

test('SerialBuffer helpers preserve chunk identity and binary data without escaping event scope', () => {
	const binary = compile(`${uart}import {identity,checksum} from './bytes';
		serial.onData(buffer=>{const copy=identity(buffer);console.log(copy===buffer,checksum(copy));serial.write(copy);});`, {
		'bytes.ts': `import type {SerialBuffer} from '@uvm/hardware';
			export function identity(buffer:SerialBuffer):SerialBuffer{return buffer;}
			export function checksum(buffer:SerialBuffer):number{let total=0;let index=0;while(index<buffer.length){total+=buffer[index];index++;}return total;}`,
	});
	const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index)).toString('hex');
	const result = execute(binary, [`serial 1 ${bytes}`, 'snapshot', 'reset', 'serial 1 00ff']);
	healthy(result);
	assert.deepEqual(result.replies[1].serialTx, [{ port: 1, data: bytes }]);
	assert.deepEqual(result.replies[1].logs, ['true 32640']);
	assert.deepEqual(result.replies[2].serialTx, []);
	assert.deepEqual(result.replies[4].serialTx, [{ port: 1, data: '00ff' }]);
	assert.deepEqual(result.replies[4].logs, ['true 255']);
	assert.ok(result.replies.every(reply => reply.serial[0].rxPending === 0));
	assert.throws(() => compile(`${uart}import {state} from '@uvm/core';const saved=state(null);
		function identity(buffer:SerialBuffer):SerialBuffer{return buffer;}
		serial.onData(buffer=>{saved.value=identity(buffer);});`), /assignable|scalar/);
});

test('uncaught helper exceptions and fatal buffer traps retain callback phase and reset behavior', () => {
	const click = execute(screen(`function fail():number{throw new Error('helper failed');}`, 'count.value',
		`try{count.value=fail();}finally{console.log('click cleanup');}`), ['click 2', 'reset']);
	assert.equal(click.status, 0, click.stderr);
	assert.equal(click.replies[1].faulted, true);
	assert.equal(click.replies[1].failure.kind, 'exception');
	assert.equal(click.replies[1].failure.phase, 'click');
	assert.equal(click.replies[1].failure.message, 'helper failed');
	assert.deepEqual(click.replies[1].logs, ['click cleanup']);
	assert.equal(click.replies[2].faulted, false);
	const serial = execute(compile(`${uart}function pastEnd(buffer:SerialBuffer):number{return buffer[buffer.length];}
		serial.onData(buffer=>{try{console.log(pastEnd(buffer));}catch(error){console.log('must not catch');}
		finally{console.log('must not finalize');}});`), ['serial 1 00ff', 'reset']);
	assert.equal(serial.status, 0, serial.stderr);
	assert.equal(serial.replies[1].failure.kind, 'runtime');
	assert.equal(serial.replies[1].failure.phase, 'serial');
	assert.match(serial.replies[1].failure.message, /index|bounds/);
	assert.deepEqual(serial.replies[1].logs, []);
	assert.deepEqual(serial.replies[1].serialTx, []);
	assert.equal(serial.replies[2].faulted, false);
	assert.equal(serial.replies[2].serial[0].rxPending, 0);
});

test('32 arguments, library parameter forms, nested declarations and synchronous generators work', () => {
	const parameters = count => Array.from({ length: count }, (_, index) => `p${index}:number`).join(',');
	const arguments_ = count => Array.from({ length: count }, (_, index) => index).join(',');
	const result = execute(compile(`function edges(${parameters(32)}):number{return p0+p31;}console.log(edges(${arguments_(32)}));`));
	healthy(result); assert.deepEqual(result.replies[0].logs, ['31']);
	const indirect = count => `function size(...xs:number[]){return xs.length;}
		function forward(callback:(...xs:number[])=>number){return callback(${arguments_(count)});}
		console.log(forward(size));`;
	const limit = execute(compile(indirect(32)));
	healthy(limit); assert.deepEqual(limit.replies[0].logs, ['32']);
	assert.throws(() => compile(indirect(33)), /at most 32 arguments/);
	assert.throws(() => compile(`function tooMany(${parameters(33)}):number{return p0;}console.log(tooMany(${arguments_(33)}));`), /32.*(argument|parameter)|(argument|parameter).*32/i);
	for (const source of [
		`function f(value:number=1):number{return value;}console.log(f());`,
		`function f(value?:number):number{return 0;}console.log(f());`,
		`function f(...values:number[]):number{return 0;}console.log(f(1));`,
		`function f({value}:{value:number}):number{return value;}console.log(f({value:1}));`,
		`function f<T>(value:T):T{return value;}console.log(f(1));`,
		`function f(value:number):number{return value;}const callbacks=[f];console.log(callbacks[0](1));`,
		`function outer(value:number):number{function inner():number{return value;}return inner();}console.log(outer(1));`,
	]) healthy(execute(compile(source)));
	const generated=execute(compile(`function* f():Generator<number,void,undefined>{yield 1;}console.log(f().next().value);`));
	healthy(generated);assert.deepEqual(generated.replies[0].logs,['1']);
	assert.throws(()=>compile(`async function* f():AsyncGenerator<number,void,undefined>{yield 1;}f();`),/Async generators are not implemented/i);
});

test('module initialization executes once while GPIO capabilities cannot be forged or constructed in helpers', () => {
	const initialized=execute(compile(`import {value} from './effect';console.log(value);`, {
		'effect.ts': `console.log('module effect');export const value=1;`,
	}));
	healthy(initialized);assert.deepEqual(initialized.replies[0].logs,['module effect','1']);
	assert.throws(() => compile(`${hardware}function allocate():GpioOutput{return gpio.output({pin:7});}allocate();`), /entry top level|resource setup|static/i);
	const inputWrite=execute(compile(`${hardware}const input=gpio.input({pin:6});toggle(input);`));
	assert.notEqual(inputWrite.status,0);assert.equal(inputWrite.replies[0].faulted,true);
	assert.match(inputWrite.replies[0].failure.message,/output/);
	assert.throws(() => compile(`${hardware}const fake:GpioOutput={read(){return false;},write(value:boolean){}};toggle(fake);`), /__uvmGpio|missing|assignable/);
	assert.throws(() => compile(`${hardware}import {state} from '@uvm/core';const pin=gpio.output({pin:7});const saved=state(pin);`), /overload|scalar/);
	assert.throws(() => compile(`${hardware}const first=gpio.output({pin:7});const second=gpio.input({pin:7});toggle(first);`), /conflicts/);
});

test('bootstrap entry styles carry board policy while direct App.tsx entries are rejected', () => {
	assert.equal(compile('console.log("startup");').toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(compile(`${hardware}const pin=gpio.output({pin:7});pin.write(true);console.log(pin.read());`).toString('ascii', 0, 4), 'UVMQ');
	assert.equal(compile(`${uart}serial.onReadable(()=>{});`).toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(compile(`try{console.log('body');}finally{console.log('cleanup');}`).toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(compile(`${uart}serial.onData(buffer=>serial.write(buffer));`).toString('ascii', 0, 4), 'UVMQ');
	assert.throws(() => compileSource(`import {View} from '@uvm/ui';export function App(){return <View/>;}`, { fileName: 'app.tsx' }), /main\.ts bootstrap/);
});

test('module example runs SDK GPIO helpers from a UI event and restores state on reset', () => {
	const result = execute(compileFile(join(root, 'examples/modules/main.tsx')), ['click 3', 'click 3', 'reset']);
	healthy(result);
	assert.deepEqual(result.replies.map(reply => reply.gpio[0].value), [false, true, false, false]);
	assert.deepEqual(result.replies.map(reply => reply.widgets[2].text), ['Changes: 0', 'Changes: 1', 'Changes: 2', 'Changes: 0']);
});
