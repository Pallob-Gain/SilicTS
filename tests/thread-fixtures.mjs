// SilicTS real-thread integration fixtures. Project license not yet selected.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { replyLines } from '../tools/protocol.mjs';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
export const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
export const imports = `import {Thread,Shared,Mutex,Notify,Signal,SignalQueue} from '@silicts/thread';`;

// Both protocol symbols belong to the immutable package. The actual iterators,
// generator frames and async completions are created on the worker owner.
export const iteratorWorkerSource = `
const iteratorWorker=Thread.spawn(()=>{
    let closed=0;let sum=0;
    const synchronous={*[Symbol.iterator]():Generator<number,void,undefined>{try{yield 2;yield 3;}finally{closed++;}}};
    for(const value of synchronous){sum+=value;}
    return String(sum)+':'+String(closed);
});
console.log('worker iterators',await iteratorWorker.join());
const asyncIteratorWorker=Thread.spawn(async()=>{
    let closed=0;let sum=0;
    const asynchronous={ [Symbol.asyncIterator](){return {
        async next():Promise<IteratorResult<number>>{return {done:false,value:7};},
        async return():Promise<IteratorResult<number>>{closed++;return {done:true,value:undefined};}
    };}};
    for await(const value of asynchronous){sum+=value;break;}
    return String(sum)+':'+String(closed);
});
console.log('worker async iterators',await asyncIteratorWorker.join());`;
export const iteratorWorkerLogs = ['worker iterators 5:1', 'worker async iterators 7:1'];

export function fixture() {
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'threads-test-'));
	let sequence = 0;
	return {
		directory,
		compile(source) {
			const file = join(directory, `app-${sequence++}.uvm`);
			const binary = compileSource(imports + '\n' + source, { fileName: join(directory, 'main.ts'), target: 'desktop' });
			writeFileSync(file, binary);
			return { file, binary };
		},
		close() {
			assert.equal(dirname(resolve(directory)), output);
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

export async function execute(executable, args, { reset = false, fault = false, onSnapshot } = {}) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const logs = [], snapshots = [];
	let pending = '', stderr = '', finished = false;
	await new Promise((resolve, reject) => {
		const timeout = setTimeout(() => fail(new Error(`Thread program timed out: ${stderr}\n${logs.join('\n')}`)), 20000);
		function fail(error) { clearTimeout(timeout); child.kill(); reject(error); }
		child.on('error', fail);
		child.stderr.on('data', bytes => { stderr += bytes; });
		replyLines(child.stdout).on('data', bytes => {
			pending += bytes;
			let end;
			while ((end = pending.indexOf('\n')) >= 0) {
				const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1);
				if (!line) continue;
				try {
					const snapshot = JSON.parse(line);
					snapshots.push(snapshot); logs.push(...(snapshot.logs ?? []));
					onSnapshot?.(snapshot, child);
					if (!finished && (snapshot.faulted || snapshot.logs?.includes('done'))) {
						assert.equal(snapshot.faulted, fault, JSON.stringify(snapshot));
						if (reset) { reset = false; child.stdin.write('reset\n'); }
						else { finished = true; child.stdin.end('quit\n'); }
					}
				} catch (error) { fail(error); return; }
			}
		});
		child.once('close', code => {
			clearTimeout(timeout);
			try {
				assert.ok(finished, `Premature thread host exit (${code}): ${stderr}\n${logs.join('\n')}`);
				assert.equal(code, fault ? 1 : 0, stderr);
				resolve();
			} catch (error) { reject(error); }
		});
	});
	return { logs, snapshots, stderr };
}
