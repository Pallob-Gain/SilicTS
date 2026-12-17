// uVM scheduler/watchdog SDK and interpreter integration tests.
// Project license not yet selected. Applications execute compiled packages.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const system = `import {scheduler,watchdog,type Watchdog} from '@uvm/system';`;
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'system-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });

function compile(source, files = {}, options = {}) {
	return compileSource(source, { fileName: join(temporary, 'main.ts'), files, ...options });
}
function execute(binary, commands = [], args = []) {
	const file = join(temporary, `${sequence++}.uvm`);
	writeFileSync(file, binary);
	const result = spawnSync(runtime, [file, ...args], { cwd: root, encoding: 'latin1', timeout: 15000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')), maxBuffer: 4 * 1024 * 1024, windowsHide: true });
	assert.equal(result.error, undefined, result.error?.message);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
function healthy(result) {
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => reply.type === 'snapshot' && reply.faulted === false), result.stdout);
}

test('normal execution completes one million iterations without an explicit budget', () => {
	const result = execute(compile(`let sum:i64=0;for(let i=0;i<1000000;i++){sum+=i;}console.log(sum);`));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['499999500000']);
	assert.ok(result.replies[0].metrics.instructions > 10000000);
});

test('unused system imports stay inert and unreachable watchdog start never arms a timer', () => {
	const unused = compile(`${system}console.log('unused');`);
	assert.equal(unused.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.deepEqual(execute(unused, [], ['--inspect']).replies[0].nativeImports, []);
	healthy(execute(unused));
	const result = execute(compile(`${system}
		if(false){watchdog.start({timeoutMs:1});}
		let sum:i64=0;for(let i=0;i<1000000;i++){sum+=i;}console.log(sum);`));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['499999500000']);
});

test('system options evaluate once, opaque handles cross helpers, and yield preserves finally ordering', () => {
	const result = execute(compile(`${system}
		function timeout():int{console.log('options');return 10000;}
		function start(ms:int):Watchdog{return watchdog.start({timeoutMs:ms});}
		function work(wdt:Watchdog):int{
			try{for(let i=0;i<3;i++){scheduler.yield();wdt.feed();}return 7;}
			finally{console.log('finally');}
		}
		const wdt=start(timeout());console.log(work(wdt));wdt.stop();
		const options:{timeoutMs:int}={timeoutMs:10000};const next=watchdog.start(options);watchdog.feed(next);watchdog.stop(next);
		let timeoutMs:int=10000;const last=watchdog.start({timeoutMs});last.stop();
		console.log('done');`), ['reset', 'dispose', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	for (const index of [0, 1, 3]) {
		assert.equal(result.replies[index].faulted, false);
		assert.deepEqual(result.replies[index].logs, ['options', 'finally', '7', 'done']);
	}
	assert.equal(result.replies[2].disposed, true);
});

test('reset and disposal clean a still-armed watchdog before the next startup', () => {
	const result = execute(compile(`${system}watchdog.start({timeoutMs:10000});console.log('armed');`),
		['reset', 'dispose', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	for (const index of [0, 1, 3]) {
		assert.equal(result.replies[index].faulted, false);
		assert.deepEqual(result.replies[index].logs, ['armed']);
	}
});

test('watchdog expiry interrupts a tight loop and yielding does not implicitly feed it', () => {
	for (const body of ['', 'scheduler.yield();']) {
		const result = execute(compile(`${system}const wdt=watchdog.start({timeoutMs:20});
			try{while(true){${body}}}catch(error){console.log('must not catch');}finally{console.log('must not finalize');}`));
		assert.equal(result.status, 1, result.stderr);
		const snapshot = result.replies[0];
		assert.equal(snapshot.faulted, true);
		assert.equal(snapshot.disposed, true);
		assert.equal(snapshot.failure.kind, 'runtime');
		assert.equal(snapshot.failure.message, 'application watchdog timeout');
		assert.deepEqual(snapshot.logs, []);
	}
});

test('armed watchdog expires while the headless host is idle without another command', { timeout: 10000 }, async t => {
	const file = join(temporary, `${sequence++}.uvm`);
	writeFileSync(file, compile(`${system}watchdog.start({timeoutMs:100});console.log('armed');`));
	const child = spawn(runtime, [file], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	t.after(() => { if (child.exitCode === null) child.kill(); });
	child.stderr.setEncoding('utf8');
	let pending = '', stderr = '';
	const snapshots = [];
	const status = await new Promise((resolveStatus, reject) => {
		const timeout = setTimeout(() => { child.kill(); reject(new Error('Idle watchdog did not emit a fatal snapshot')); }, 7000);
		child.on('error', error => { clearTimeout(timeout); reject(error); });
		child.stderr.on('data', chunk => { stderr += chunk; });
		replyLines(child.stdout).on('data', chunk => {
			pending += chunk;
			for (let newline; (newline = pending.indexOf('\n')) >= 0;) {
				const line = pending.slice(0, newline).trim();
				pending = pending.slice(newline + 1);
				if (!line) continue;
				try {
					const snapshot = JSON.parse(line);
					snapshots.push(snapshot);
					if (snapshot.faulted === true) child.stdin.end('quit\n');
				} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
			}
		});
		child.on('exit', code => { clearTimeout(timeout); resolveStatus(code); });
	});
	assert.equal(status, 1, stderr);
	assert.equal(snapshots.length, 2);
	assert.equal(snapshots[0].faulted, false);
	assert.deepEqual(snapshots[0].logs, ['armed']);
	assert.equal(snapshots[1].disposed, true);
	assert.equal(snapshots[1].failure.kind, 'runtime');
	assert.equal(snapshots[1].failure.message, 'application watchdog timeout');
});

test('explicit instruction budgets still stop execution and remain fatal across yield/finally', () => {
	const result = execute(compile(`${system}
		try{while(true){scheduler.yield();}}catch(error){console.log('must not catch');}finally{console.log('must not finalize');}`), [], ['--budget', '100']);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.replies[0].failure.message, /instruction budget exhausted/);
	assert.deepEqual(result.replies[0].logs, []);
});

test('watchdog validates timeout, single ownership and stale identities at runtime', () => {
	for (const [source, error] of [
		[`watchdog.start({timeoutMs:0});`, /timeout|milliseconds/i],
		[`watchdog.start({timeoutMs:-1});`, /timeout|milliseconds/i],
		// A fractional timeout below 1 ms truncates to zero in the int option.
		[`watchdog.start({timeoutMs:0.5});`, /timeout|milliseconds/i],
		[`watchdog.start({timeoutMs:1073741824});`, /timeout|milliseconds/i],
		[`watchdog.start({timeoutMs:2147483648});`, /timeout|milliseconds/i],
		[`watchdog.start({timeoutMs:0.0/0.0});`, /timeout|milliseconds/i],
		[`watchdog.start({timeoutMs:10000});watchdog.start({timeoutMs:10000});`, /already|active/i],
		[`const wdt=watchdog.start({timeoutMs:10000});wdt.stop();wdt.feed();`, /stale|active|stopped/i],
		[`const wdt=watchdog.start({timeoutMs:10000});wdt.stop();wdt.stop();`, /stale|active|stopped/i],
		[`const wdt=watchdog.start({timeoutMs:10000});wdt.stop();watchdog.start({timeoutMs:10000});wdt.feed();`, /stale|active|stopped/i],
	]) {
		const result = execute(compile(system + source));
		assert.equal(result.status, 1, source);
		assert.equal(result.replies[0].failure.kind, 'runtime');
		assert.match(result.replies[0].failure.message, error, source);
	}
});

test('system bindings reject forged handles, option tricks and effects hidden in pure helpers', () => {
	for (const source of [
		`watchdog.start({});`,
		`watchdog.start({timeoutMs:'slow'});`,
		`watchdog.start({timeoutMs:1000,extra:true});`,
		`const options={timeoutMs:1000,extra:true};watchdog.start(options);`,
		`const options={timeoutMs:1000};options.timeoutMs=2000;watchdog.start(options);`,
		`const options={timeoutMs:1000};function change(value:{timeoutMs:int}){value.timeoutMs=2000;return value;}watchdog.start(change(options));`,
		`watchdog.start({...{timeoutMs:1000}});`,
		`watchdog.start({get timeoutMs(){return 1000;}});`,
		`watchdog.start({['timeoutMs']:1000});`,
		`watchdog.feed(1);`,
		`const fake={feed(){},stop(){}};watchdog.feed(fake);`,
		`const fake=1 as unknown as Watchdog;fake.feed();`,
		`const fake:Watchdog={feed(){},stop(){}};fake.stop();`,
	]) assert.throws(() => compile(system + source), /:\d+:\d+:/, source);
	assert.throws(() => compile(`${system}import {gpio} from '@uvm/hardware';const pin=gpio.output({pin:7});watchdog.feed(pin);`), /assignable|handle/);
	assert.throws(() => compile(`${system}import {gpio} from '@uvm/hardware';const wdt=watchdog.start({timeoutMs:1000});gpio.read(wdt);`), /assignable|handle/);
	assert.throws(() => compile(`${system}import {uart} from '@uvm/hardware';const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});
		const wdt=watchdog.start({timeoutMs:1000});serial.onData((buffer)=>wdt.feed());`), /capture startup local/);
	assert.throws(() => compile(`${system}import {View,Text,render} from '@uvm/ui';import {createDisplay} from '@uvm/display';
		function value():int{scheduler.yield();return 1;}
		function App(){return <View><Text>{value()}</Text></View>;}
		const display=createDisplay({driver:'virtual',width:100,height:100});render(App,{display});`, {},
		{ fileName: join(temporary, 'effect.tsx') }), /Reactive bindings cannot/);
});
