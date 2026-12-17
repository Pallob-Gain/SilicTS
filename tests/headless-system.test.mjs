// uVM headless host cancellation and recovery integration. No project license selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { findClang, buildAot } from '../tools/aot.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const suffix = process.platform === 'win32' ? '.exe' : '';
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', `uvm-runtime${suffix}`);
let directory, sequence = 0, clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'headless-system-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });

function compile(source) {
	const input = join(directory, `${sequence++}.uvm`);
	writeFileSync(input, compileSource(source, { fileName: join(directory, 'main.tsx') }));
	return input;
}
function run(input, commands, timeout = 10000) {
	const result = spawnSync(runtime, [input], { cwd: root, input: commands, encoding: 'latin1', timeout, windowsHide: true });
	assert.equal(result.error, undefined, result.error?.message);
	return { ...result, snapshots: decodeOutput(result.stdout) };
}

test('ordinary prebuffered reset and quit preserve startup and protocol order', () => {
	const input = compile(`let sum:i64=0;for(let i=0;i<1000000;i++){sum+=i;}console.log(sum);`);
	// This checks FIFO ordering across two *complete* million-step startup
	// loops under the debug interpreter. The urgent cases keep their deadline.
	const result = run(input, 'reset\nsnapshot\nquit\n', 60000);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.snapshots.length, 3);
	assert.ok(result.snapshots.every(snapshot => snapshot.faulted === false));
	assert.deepEqual(result.snapshots[0].logs, ['499999500000']);
	assert.deepEqual(result.snapshots[1].logs, ['499999500000']);
});

test('urgent headless controls interrupt unlimited startup even behind a full input queue', () => {
	const input = compile('while(true){}');
	for (const commands of ['interrupt dispose\nquit\n', `${'snapshot\n'.repeat(100)}interrupt dispose\nquit\n`]) {
		const result = run(input, commands);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.snapshots.length, 2);
		assert.equal(result.snapshots[0].faulted, true);
		assert.equal(result.snapshots[0].failure.message, 'application execution cancelled');
		assert.equal(result.snapshots[1].disposed, true);
		assert.equal(result.snapshots[1].faulted, false);
	}
	const quit = run(input, 'interrupt quit\n');
	assert.equal(quit.status, 1);
	assert.equal(quit.snapshots.length, 1);
	assert.equal(quit.snapshots[0].failure.message, 'application execution cancelled');
});

const callbackSource = `import {createDisplay} from '@uvm/display';import {render,View,Button} from '@uvm/ui';
function App(){return <View><Button onClick={()=>{while(true){}}}>Block</Button></View>;}
const display=createDisplay({driver:'virtual',width:100,height:100});render(App,{display});`;

async function recover(executable, args) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	let buffer = '', stderr = '', timer, closed = false;
	child.once('close', () => { closed = true; });
	const snapshots = [];
	try {
		await new Promise((resolve, reject) => {
			const timeout = setTimeout(() => { child.kill(); reject(new Error(`Headless recovery timed out: ${stderr}`)); }, 10000);
			child.on('error', reject);
			child.stderr.on('data', bytes => { stderr += bytes; });
			replyLines(child.stdout).on('data', bytes => {
				buffer += bytes;
				let newline;
				while ((newline = buffer.indexOf('\n')) !== -1) {
					const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
					if (!line) continue;
					try {
						const snapshot = JSON.parse(line); snapshots.push(snapshot);
						if (snapshots.length === 1) {
							assert.equal(snapshot.faulted, false);
							const button = snapshot.widgets.find(widget => widget.kind === 'Button');
							assert.ok(button);
							child.stdin.write(`click ${button.id}\n`);
							timer = setTimeout(() => child.stdin.write('interrupt reset\n'), 150);
						} else if (snapshots.length === 2) {
							assert.equal(snapshot.faulted, true);
							assert.equal(snapshot.failure.message, 'application execution cancelled');
						} else if (snapshots.length === 3) {
							assert.equal(snapshot.faulted, false);
							assert.equal(snapshot.disposed, false);
							child.stdin.end('quit\n');
						}
					} catch (error) { child.kill(); reject(error); }
				}
			});
			child.on('close', code => {
				clearTimeout(timeout);
				try { assert.equal(code, 0, stderr); assert.equal(snapshots.length, 3); resolve(); }
				catch (error) { reject(error); }
			});
		});
	} finally {
		clearTimeout(timer);
		if (!closed) {
			child.kill();
			await new Promise(resolve => child.once('close', resolve));
		}
	}
}

test('urgent reset interrupts a running callback and starts a fresh cancellation generation', { timeout: 15000 }, async () => {
	await recover(runtime, [compile(callbackSource)]);
});

test('LLVM headless host supports the same callback cancellation and recovery', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 120000,
}, async () => {
	assert.ok(clang, missing);
	const input = compile(callbackSource);
	const native = join(directory, `headless-native${suffix || '.native'}`);
	await buildAot({ input, output: native, clang }, { quiet: true });
	await recover(native, []);
});

test('unknown urgent commands report an error without cancelling normal execution', () => {
	const result = run(compile('console.log("ready");'), 'interrupt reboot\nquit\n');
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.snapshots[0].faulted, false);
	assert.equal(result.snapshots[1].type, 'error');
	assert.match(result.snapshots[1].message, /interrupt expects/);
});
