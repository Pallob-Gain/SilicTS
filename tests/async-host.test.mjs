// uVM asynchronous host lifecycle integration. No project license selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'async-host-')); });
after(() => {
	if (directory) {
		assert.equal(dirname(resolve(directory)), output);
		rmSync(directory, { recursive: true, force: true });
	}
});

function compile(source, packageVersion) {
	const input = join(directory, `${sequence++}.uvm`);
	writeFileSync(input, compileSource(source, { fileName: join(directory, 'main.ts'), packageVersion }));
	return input;
}
function snapshots(stdout) {
	return stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

test('CLI streams async startup and drains work after input EOF', () => {
	const input = compile(`console.log('before');
		await new Promise<void>(resolve=>setTimeout(resolve,20)); console.log('after');`);
	const result = spawnSync(process.execPath, ['tools/silicts.mjs', 'run', input, '--runtime', runtime],
		{ cwd: root, encoding: 'utf8', timeout: 15000, windowsHide: true });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stderr);
	const replies = snapshots(result.stdout);
	assert.deepEqual(replies.flatMap(reply => reply.logs), ['before', 'after']);
	assert.ok(replies.every(reply => reply.faulted === false));
});

test('headless EOF keeps an interval alive until its callback clears it', () => {
	const input = compile(`let count=0;const interval=setInterval(()=>{
		count++;console.log(count);if(count===3)clearInterval(interval);
	},5);`);
	const result = spawnSync(runtime, [input], { cwd: root, input: '', encoding: 'latin1', timeout: 10000, windowsHide: true });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(decodeOutput(result.stdout).flatMap(reply => reply.logs), ['1', '2', '3']);
});

async function recover(command, source) {
	const input = compile(source ?? `console.log('started');
		await new Promise<void>(resolve=>setTimeout(resolve,100));console.log('finished');`, source ? 38 : undefined);
	const child = spawn(runtime, [input], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	let buffer = '', stderr = '', closing;
	const replies = [];
	try {
		await new Promise((resolveRun, reject) => {
			const deadline = setTimeout(() => { child.kill(); reject(new Error(`Async recovery timed out: ${stderr}`)); }, 10000);
			child.stderr.on('data', chunk => { stderr += chunk; });
			replyLines(child.stdout).on('data', chunk => {
				buffer += chunk;
				let newline;
				while ((newline = buffer.indexOf('\n')) >= 0) {
					const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
					if (!line) continue;
					try {
						const reply = JSON.parse(line); replies.push(reply);
						assert.equal(reply.faulted, false, JSON.stringify(reply.failure));
						if (replies.length === 1) child.stdin.write(`${command}\n`);
						if (replies.length === 2) closing = setTimeout(() => child.stdin.end('quit\n'), 250);
					} catch (error) { child.kill(); reject(error); }
				}
			});
			child.on('error', error => { clearTimeout(deadline); reject(error); });
			child.on('close', code => {
				clearTimeout(deadline);
				if (code === 0) resolveRun(); else reject(new Error(`Host exited ${code}: ${stderr}`));
			});
		});
	} finally {
		clearTimeout(closing);
		if (child.exitCode === null) child.kill();
	}
	return replies;
}

test('reset drops suspended work from the previous mount', async () => {
	const replies = await recover('reset');
	assert.deepEqual(replies.flatMap(reply => reply.logs), ['started', 'started', 'finished']);
});

test('reset and disposal isolate live callback cells across private async iterator suspension', async () => {
	const source = `
		async function work(start:number) {
			let total = 0;
			const add = (v:number) => { total += v; return total; };
			const steps = {
				[Symbol.asyncIterator]() {
					let i = start;
					return { async next():Promise<IterationResult<number>> {
						if (i === 4) return {done:true};
						return {value:i++ & 3};
					} };
				}
			};
			console.log('open');
			for await (const value of steps) {
				if (value === 2) await new Promise<void>(resolve => setTimeout(() => {
					total += 10;
					resolve();
				}, 100));
				add(value);
			}
			console.log('finished', total);
		}
		await work(1);`;
	const reset = await recover('reset', source);
	assert.deepEqual(reset.flatMap(f => f.logs), ['open', 'open', 'finished 16']);
	const disposed = await recover('dispose', source);
	assert.deepEqual(disposed.flatMap(f => f.logs), ['open']);
	assert.equal(disposed.at(-1).disposed, true);
});

test('dispose cancels pending timers and Promise continuations', async () => {
	const replies = await recover('dispose');
	assert.deepEqual(replies.flatMap(reply => reply.logs), ['started']);
	assert.equal(replies.at(-1).disposed, true);
});
