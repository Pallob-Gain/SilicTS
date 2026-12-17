// uVM asynchronous compiler and runtime conformance. Project license not selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { replyLines } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'async-tests-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
const compile = source => compileSource(source, { fileName: join(temporary, source.includes('<View') ? 'main.tsx' : 'main.ts') });

async function run(source, { fault = false, reset = false, budget, commands = [] } = {}) {
	const file = join(temporary, `${sequence++}.uvm`);
	writeFileSync(file, compile(source));
	const child = spawn(runtime, [file, ...(budget ? ['--budget', String(budget)] : [])], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const snapshots = [], logs = [];
	let pending = '', stderr = '', completed = false;
	await new Promise((resolve, reject) => {
		const timeout = setTimeout(() => { child.kill(); reject(new Error(`Async execution timed out: ${stderr}\n${logs.join('\n')}`)); }, 10000);
		child.on('error', error => { clearTimeout(timeout); reject(error); });
		child.stderr.on('data', value => { stderr += value; });
		replyLines(child.stdout).on('data', value => {
			pending += value;
			let end;
			while ((end = pending.indexOf('\n')) >= 0) {
				const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1);
				if (!line) continue;
				try {
					const snapshot = JSON.parse(line); snapshots.push(snapshot); logs.push(...snapshot.logs);
					if (snapshots.length === 1 && commands.length) child.stdin.write(commands.join('\n') + '\n');
					if (snapshot.faulted || snapshot.logs.includes('done')) {
						assert.equal(snapshot.faulted, fault, JSON.stringify(snapshot));
						if (reset) { reset = false; child.stdin.write('reset\n'); }
						else { completed = true; child.stdin.end('quit\n'); }
					}
				} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
			}
		});
		child.once('close', code => {
			clearTimeout(timeout);
			try { assert.ok(completed, `Premature exit: ${stderr}`); assert.equal(code, fault ? 1 : 0, stderr); resolve(); }
			catch (error) { reject(error); }
		});
	});
	return { snapshots, logs };
}

test('async and timer capabilities compile while unused async helpers add no runtime work', () => {
	assert.deepEqual(compile(`async function unused():Promise<void>{await Promise.resolve();}console.log('plain');`), compile(`console.log('plain');`));
	assert.deepEqual(compile(`let value=0;async function unused():Promise<void>{console.log(value);await Promise.resolve();}console.log('plain');`), compile(`let value=0;console.log('plain');`));
	const binary = compile(`async function work():Promise<void>{await new Promise<void>(resolve=>setTimeout(resolve,1));}await work();`);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC); assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
});

test('Current package policy preserves immediate synchronous startup failure and GPIO cleanup', async () => {
	const result = await run(`import {gpio} from '@silicts/hardware';const led=gpio.output({pin:7});
		led.write(true);try{throw new Error('panic');}finally{console.error('cleanup');}`, { fault: true });
	assert.equal(result.snapshots[0].faulted, true);
	assert.deepEqual(result.snapshots[0].gpio, []);
	assert.deepEqual(result.snapshots[0].logs, ['cleanup']);
	// Snapshots carry no static package metadata (host protocol v1), so no board policy.
	assert.equal('application' in result.snapshots[0], false);
});

test('Current package policy preserves top-level await and explicit async Promise ordering', async () => {
	const result = await run(`import {gpio} from '@silicts/hardware';const led=gpio.output({pin:7});
		async function value():Promise<int>{return 42;}
		led.write(true);const pending=value();console.log('before');
		await new Promise<void>(resolve=>setTimeout(resolve,10));
		console.log('value',await pending);led.write(false);console.log('done');`);
	assert.deepEqual(result.snapshots[0].logs, ['before']);
	assert.equal(result.snapshots[0].faulted, false);
	assert.equal(result.snapshots[0].gpio[0].value, true);
	assert.deepEqual(result.logs, ['before', 'value 42', 'done']);
	assert.equal(result.snapshots.at(-1).gpio[0].value, false);
});

test('private scalar calls retain their await turn, escaped promises keep their identity and exact widths', async () => {
	const result = await run(`
		async function step(n:i32):Promise<i32> { const t = n + 2; return t * t; }
		async function retain(n:u16):Promise<u16> { return n; }
		const first = retain(u16(65535)), second = retain(u16(65535));
		console.log(first === second);
		const queued = Promise.resolve(u16(65535)).then(value => {
			console.log('peer', value);
			return value;
		});
		console.log('step', await step(3));
		const result:u16 = await queued;
		console.log(result, await first, await second);
		console.log('done');
	`);
	assert.deepEqual(result.logs, ['false', 'peer 65535', 'step 25', '65535 65535 65535', 'done']);
});

test('microtasks run after their current task and before the next timer', async () => {
	const result = await run(`async function one():Promise<int>{console.log('begin');await 1;console.log('resume');return 4;}
		const pending=one();setTimeout(()=>console.log('timer'),0);console.log('caller');console.log('value',await pending);
		await new Promise<void>(resolve=>setTimeout(resolve,5));console.log('done');`);
	assert.deepEqual(result.logs, ['begin', 'caller', 'resume', 'value 4', 'timer', 'done']);
});

test('timer cancellation aliases and interval closures retain shared lexical cells', async () => {
	const source = `let ticks=0;const discarded=setInterval(()=>console.log('bad interval'),1);clearTimeout(discarded);
		clearTimeout(undefined);clearInterval(undefined);clearTimeout(123456);
		const cancelled=setTimeout(()=>console.log('bad timeout'),1);clearInterval(cancelled);
		await new Promise<void>(resolve=>{const id=setInterval(()=>{ticks++;if(ticks===3){clearInterval(id);resolve();}},1);});
		console.log('ticks',ticks);console.log('done');`;
	assert.deepEqual((await run(source, { reset: true })).logs, ['ticks 3', 'done', 'ticks 3', 'done']);
});

test('for-let callbacks retain per-iteration bindings and function values share captures', async () => {
	const result = await run(`let total=0;function add(value:int):int{total+=value;return total;}
		const alias=add;console.log('alias',alias(2));
		for(let index=0;index<3;index++){setTimeout(()=>console.log('index',index),1);}
		const plus=(value:int)=>{total+=value;return total;};console.log('plus',plus(3));
		await new Promise<void>(resolve=>setTimeout(resolve,10));console.log('done');`);
	assert.deepEqual(result.logs, ['alias 2', 'plus 5', 'index 0', 'index 1', 'index 2', 'done']);
});

test('for-let initializer closures retain the initializer environment before the first iteration', async () => {
	const result = await run(`let initial=():int=>0;function capture(fn:()=>int):int{initial=fn;return 0;}
		for(let index=capture(()=>index);index<2;index++){index++;console.log('initial',initial(),'loop',index);}
		console.log('done');`);
	assert.deepEqual(result.logs, ['initial 0 loop 1', 'done']);
});

test('executor throws and rejected await preserve catch/finally across asynchronous cleanup', async () => {
	const result = await run(`async function fail():Promise<void>{try{await new Promise<void>(()=>{throw new Error('failure');});}
		catch(error){console.log('caught',error instanceof Error);throw error;}
		finally{await new Promise<void>(resolve=>setTimeout(resolve,1));console.log('cleanup');}}
		try{await fail();}catch(error){console.log('outer',error instanceof Error);}
		console.log('done');`);
	assert.deepEqual(result.logs, ['caught true', 'cleanup', 'outer true', 'done']);
});

test('Date UTC values and monotonic microseconds are executable runtime values', async () => {
	const result = await run(`import {timer} from '@uvm/system';const start=timer.getMicroseconds();
		const date=new Date('2024-02-29T12:34:56.789Z');
		console.log(date.getUTCFullYear(),date.getUTCMonth(),date.getUTCDate(),date.getUTCDay());
		console.log(date.getUTCHours(),date.getUTCMinutes(),date.getUTCSeconds(),date.getUTCMilliseconds(),date.getTimezoneOffset());
		console.log(date.getTime()===Date.UTC(2024,1,29,12,34,56,789),date.toISOString());
		await new Promise<void>(resolve=>setTimeout(resolve,2));console.log(timer.getMicroseconds()>start,Date.now()>0);console.log('done');`);
	assert.deepEqual(result.logs, ['2024 1 29 4', '12 34 56 789 0', 'true 2024-02-29T12:34:56.789Z', 'true true', 'done']);
});

test('Date instances retain object identity and invalid JSON dates return null', async () => {
	const result = await run(`const first=new Date(0);const alias=first;const copy=new Date(first);
		console.log(first===alias,first===copy,copy.getTime()===first.getTime());
		console.log(new Date('invalid').toJSON(),first.toJSON());console.log('done');`);
	assert.deepEqual(result.logs, ['true false true', 'null 1970-01-01T00:00:00.000Z', 'done']);
});

test('serial async callbacks retain each event buffer while other events run', async () => {
	const result = await run(`import {uart} from '@uvm/hardware';import {state} from '@uvm/core';
		const received=state(0);const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});
		serial.onData(async buffer=>{console.log('begin',buffer.toString('hex'));
			await new Promise<void>(resolve=>setTimeout(resolve,30));console.log('end',buffer.toString('hex'));
			received.value++;if(received.value===2)console.log('done');});`, { commands: ['serial 1 ff', 'serial 1 a2'] });
	assert.deepEqual(result.logs, ['begin ff', 'begin a2', 'end ff', 'end a2', 'done']);
});

test('legacy onReadable callbacks can await before reading their UART queue', async () => {
	const result = await run(`import {uart} from '@uvm/hardware';const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});
		serial.onReadable(async()=>{await new Promise<void>(resolve=>setTimeout(resolve,2));
			console.log('byte',serial.read());console.log('done');});`, { commands: ['serial 1 2a'] });
	assert.deepEqual(result.logs, ['byte 42', 'done']);
});

test('undefined throws are rejected while callable diagnostics remain supported', async () => {
	assert.throws(() => compile(`try{throw undefined;}catch(error){}`), /Thrown values must satisfy the Error protocol/);
	const result = await run(`console.error(()=>{});console.log('done');`);
	assert.deepEqual(result.logs, ['[Function]', 'done']);
	assert.ok(result.snapshots.some(snapshot => snapshot.logLevels[snapshot.logs.indexOf('[Function]')] === 'error'));
});

test('async UI handlers update retained bindings after resumption', async () => {
	const result = await run(`import {View,Text,Button,state,render} from '@uvm/ui';import {createDisplay} from '@uvm/display';
		const count=state(0);function Screen(){return <View><Button onClick={async()=>{
			await new Promise<void>(resolve=>setTimeout(resolve,2));count.value++;console.log('done');
		}}>Run</Button><Text>{count.value}</Text></View>;}
		const display=createDisplay({driver:'virtual',width:320,height:240});render(Screen,{display});`, { commands: ['click 1'] });
	assert.deepEqual(result.logs, ['done']);
	assert.ok(result.snapshots.some(snapshot => snapshot.logs.includes('done') && snapshot.widgets.some(widget => widget.text === '1')));
});

test('invalid asynchronous forms fail explicitly instead of dropping work', () => {
	for (const source of [
		`setTimeout('console.log(1)',1);`,
		`setTimeout(()=>{},1,42);`,
		`const date=new Date();date.getFullYear();`,
		`Promise.all(new Set([Promise.resolve(1)]));`,
	]) assert.throws(() => compile(source), /assignable|argument|unsupported|supports|literal|configuration|does not exist/i, source);
});
