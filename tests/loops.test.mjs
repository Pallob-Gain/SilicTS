// uVM loop lowering and abrupt-completion integration tests.
// Project license not yet selected. Applications execute as compiled bytecode.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'loops-test-')); });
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
	return { ...result, replies: decodeOutput(result.stdout) };
}
function healthy(result) {
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => reply.type === 'snapshot' && reply.faulted === false), result.stdout);
}

test('for initializes once, checks before the body, and increments after continue but not break', () => {
	const result = execute(compile(`
		function begin():int {console.log('initialize');return 0;}
		function check(value:int):boolean {console.log('check',value);return value<4;}
		function next(value:int):int {console.log('increment',value);return value+1;}
		for(let index=begin();check(index);index=next(index)) {
			console.log('body',index);if(index===1)continue;if(index===2)break;
			console.log('tail',index);
		}
		for(let index=begin();false;index=next(index))console.log('unreachable');
		console.log('done');`), ['reset']);
	healthy(result);
	const expected = ['initialize', 'check 0', 'body 0', 'tail 0', 'increment 0', 'check 1', 'body 1',
		'increment 1', 'check 2', 'body 2', 'initialize', 'done'];
	for (const snapshot of result.replies) assert.deepEqual(snapshot.logs, expected);
});

test('for supports multiple declarations, expression initializers, omitted clauses, and empty bodies', () => {
	const binary = compile(`let sum=0;
		for(let index=0,other=3;index<3;index++){sum+=index+other;other--;}
		let index=20;for(index=0;index<2;)index++;
		for(const marker=7;;){sum+=marker;break;}
		for(;;){sum++;break;}
		for(;index<4;index++);
		console.log(sum,index);`);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC, 'Loops reuse existing instructions and package formats');
	const result = execute(binary);
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['17 4']);
});

test('discarded for clauses accept void helper calls and evaluate comma expressions left to right', () => {
	const result = execute(compile(`function mark(label:string):void{console.log(label);}
		let index=99;
		for((mark('initialize'),index=0);index<2;(index++,mark('increment'))){console.log('body',index);}
		let pass=0;for(mark('next');pass<2;mark('step')){pass++;}
		console.log(index,pass);`));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['initialize', 'body 0', 'increment', 'body 1', 'increment', 'next', 'step', 'step', '2 2']);
});

test('discarded for clauses still reject void conditions and stored comma results', () => {
	const helper = 'function mark():void{}';
	for (const condition of ['mark()', '(mark(),mark())']) {
		assert.throws(() => compile(helper + `for(;${condition};){break;}`), /'void' cannot be tested for truthiness/);
	}
	for (const source of ['const stored=(mark(),mark());', 'for(let stored=(mark(),mark());false;){}']) {
		assert.throws(() => compile(helper + source), /A void result cannot be stored/);
	}
});

test('for and while keep nested loop targets and lexical shadowing separate', () => {
	const result = execute(compile(`let index=9;
		for(let index=0;index<2;index++) {
			for(let index=5;index<8;index++){if(index===7)break;console.log('inner',index);continue;}
			console.log('outer',index);
		}
		let current=0;while(current<4){current++;if(current===1)continue;if(current===3)break;console.log('while',current);}
		console.log('after',index,current);`));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['inner 5', 'inner 6', 'outer 0', 'inner 5', 'inner 6', 'outer 1', 'while 2', 'after 9 3']);
	assert.throws(() => compile('for(let index=0;index<1;index++){}console.log(index);'), /Cannot find name/);
});

// This oracle evaluates only fixed test fixtures. The simulator and runtime
// always load the compiled package and never evaluate application source.
function reference(source) {
	const logs = [];
	new Function('console', source)({ log: (...values) => logs.push(values.map(String).join(' ')) });
	return logs;
}

const completionCases = [
	['continue and break finalize before transfer', `for(let index=0;index<3;index++){try{console.log('body',index);if(index===0)continue;break;}finally{console.log('cleanup',index);}}console.log('done');`],
	['catch exits still finalize', `for(let index=0;index<3;index++){try{throw new Error(String(index));}catch(error){console.log('caught',error.message);if(index===0)continue;break;}finally{console.log('cleanup',index);}}`],
	['nested finalizers run inside out', `for(let index=0;index<2;index++){try{try{if(index===0)continue;break;}finally{console.log('inner',index);}}finally{console.log('outer',index);}}`],
	['loop inside try does not exit outer finally', `try{for(let index=0;index<3;index++){if(index===0)continue;console.log('body',index);break;}console.log('after loop');}finally{console.log('outer cleanup');}`],
	['finalizer break replaces pending return', `function run(){for(let index=0;index<2;index++){try{return 1;}finally{console.log('cleanup');break;}}return 9;}console.log(run());`],
	['finalizer continue replaces pending throw', `for(let index=0;index<2;index++){try{throw new Error('discarded');}finally{console.log('cleanup',index);continue;}}console.log('done');`],
	['finalizer return replaces pending break', `function run(){for(;;){try{break;}finally{return 7;}}return 9;}console.log(run());`],
	['finalizer return replaces pending continue', `function run(){for(;;){try{continue;}finally{return 8;}}}console.log(run());`],
	['finalizer throw replaces pending break', `try{for(;;){try{break;}finally{throw new Error('replacement');}}}catch(error){console.log(error.message);}`],
	['finalizer-local loop does not replace return', `function run(){try{return 1;}finally{for(let index=0;index<3;index++){if(index===0)continue;console.log('cleanup',index);break;}console.log('cleanup end');}}console.log(run());`],
	['finalizer continue replaces pending break', `for(let index=0;index<2;index++){try{break;}finally{console.log('cleanup',index);continue;}}console.log('done');`],
	['finalizer break replaces pending continue', `for(let index=0;index<2;index++){try{continue;}finally{console.log('cleanup',index);break;}}console.log('done');`],
	['catching a finalizer throw cancels pending break', `for(let index=0;index<2;index++){try{try{break;}finally{throw new Error('replacement');}}catch(error){console.log('caught',index,error.message);}console.log('tail',index);}`],
	['while exits finalize with correct destination', `let index=0;while(index<3){index++;try{if(index===1)continue;break;}finally{console.log('cleanup',index);}}console.log(index);`],
];

test('loop abrupt completions preserve JavaScript finally ordering and replacement rules', () => {
	for (const [label, source] of completionCases) {
		const result = execute(compile(source), ['reset']);
		healthy(result);
		for (const snapshot of result.replies) assert.deepEqual(snapshot.logs, reference(source), label);
	}
});

test('imported loop helpers remain pure and preserve reactive dependencies', () => {
	const binary = compile(`import {sum} from './logic';
		import {View,Text,Button,state,render} from '@uvm/ui';import {createDisplay} from '@uvm/display';
		const count=state(4);const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View><Text>{sum(count.value)}</Text><Button onClick={()=>{for(let index=0;index<2;index++)count.value++;}}>Run</Button></View>;}
		render(Screen,{display});`, {
		'logic.ts': `export function sum(limit:int):int{let sum=0;for(let index=0;index<limit;index++){if(index===1)continue;if(index===5)break;sum+=index;}return sum;}`,
	}, { fileName: join(temporary, 'main.tsx') });
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const result = execute(binary, ['click 2', 'reset']);
	healthy(result);
	assert.deepEqual(result.replies.map(reply => reply.widgets[1].text), ['5', '9', '5']);
	assert.equal(result.replies[1].metrics.bindingsEvaluated, 1);
	assert.deepEqual(result.replies[2].states, result.replies[0].states);
});

test('infinite for loops retain the shared fatal instruction budget and skip application cleanup', () => {
	for (const source of ['for(;;){}', 'for(;;){continue;}', 'try{for(;;){}}catch(error){console.log("must not catch");}finally{console.log("must not finalize");}']) {
		const result = execute(compile(source), ['reset'], ['--budget', '100']);
		assert.equal(result.status, 1);
		for (const snapshot of result.replies) {
			assert.equal(snapshot.faulted, true);
			assert.equal(snapshot.disposed, true);
			assert.equal(snapshot.failure.kind, 'runtime');
			assert.match(snapshot.failure.message, /instruction budget exhausted/);
			assert.deepEqual(snapshot.logs, []);
			assert.equal(snapshot.metrics.instructions, 100);
		}
	}
});

test('unsupported loop forms remain explicit compiler errors', () => {
	for (const source of [
		'for(var index=0;index<1;index++){}',
		'outer: { continue outer; }',
		'for(;;){break missing;}',
		'function sync(){for await(const value of [1,2]){}}',
	]) assert.throws(() => compile(source), /main\.ts:\d+:\d+:/, source);
});

test('for-of over an array indexes it instead of stepping an iterator', () => {
	// Executed instructions per element of `for (const value of list) sum += value`,
	// with and without custom iterator protocols in the program (which add an own
	// Symbol.iterator check and iterator cleanup), loop setup included: 12.4 and 23.5
	// when this was written; the iterator lowering took about 27 and 61.
	const perElement = protocols => {
		const run = passes => {
			const result = execute(compile(`
				const list:int[]=[];for(let index=0;index<64;index++)list.push(index);
				let sum=0;for(let pass=0;pass<${passes};pass++){for(const value of list)sum+=value;}console.log(sum);
				${protocols ? 'function* steps():Generator<int,void,undefined>{yield 1;}console.log([...steps()].length);' : ''}
			`));
			healthy(result);
			return result.replies[0].metrics.instructions;
		};
		return (run(2) - run(1)) / 64;
	};
	const plain = perElement(false), protocols = perElement(true);
	assert.ok(plain <= 13, `array for-of executed ${plain} instructions per element`);
	assert.ok(protocols <= 24, `array for-of under iterator protocols executed ${protocols} instructions per element`);
});
