#!/usr/bin/env node
// SilicTS bounded SSR producer benchmark. Project license not selected.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { buildAot } from './aot.mjs';
import { replyLines } from './protocol.mjs';

const root = resolve(import.meta.dirname, '..');
const directory = resolve(process.argv[2] ?? join(root, 'out/ssr-benchmark'));
await mkdir(directory, { recursive: true });
const source = `import {render} from '@silicts/ssr';
import {timer} from '@silicts/system';
import {App} from './app';
let bytes = 0, writes = 0, buffered = 0;
const sink = {
	tryWrite(chunk: string): boolean {
		if (buffered + chunk.length >= 4096) return false;
		buffered += chunk.length; bytes += chunk.length; writes++; return true;
	},
	write: async (chunk: string): Promise<void> => {
		buffered = chunk.length; bytes += chunk.length; writes++;
		await Promise.resolve();
	}
};
for (let index = 0; index < 12; index++) {
	bytes = 0; writes = 0; buffered = 0;
	const start = timer.getMicroseconds();
	await render(App, {name:'SilicTS device',board:'hosyond-esp32s3-2.8cap',address:'192.0.2.1',
		mode:'Wi-Fi station',simulated:false,led:false,pin:7,uptime:100,requests:100}, sink);
	const duration = timer.getMicroseconds() - start;
	if (index >= 2) console.log('SSR sample', duration, bytes, writes);
}
console.log('SSR benchmark done');`;
const files = {
	'app.jsx': await readFile(join(root, 'examples/wifi-server/src/app.jsx'), 'utf8'),
	'components/metric.jsx': await readFile(join(root, 'examples/wifi-server/src/components/metric.jsx'), 'utf8'),
};
const binary = compileSource(source, { packageVersion: CURRENT_PACKAGE_VERSION, fileName: join(directory, 'main.ts'), files, target: 'desktop' });
const input = join(directory, 'app.uvm');
await writeFile(input, binary);
const native = await buildAot({input, opt:'2', output:join(directory, process.platform === 'win32' ? 'app.exe' : 'app.native')}, {build:false, quiet:true});
const child = spawn(native.output, [], {cwd:root, windowsHide:true, stdio:['pipe','pipe','pipe']});
const result = await new Promise((resolveResult, reject) => {
	let pending = '', errorText = '', complete = false;
	const samples = [];
	const timeout = setTimeout(() => { child.kill(); reject(new Error('SSR benchmark timeout: ' + errorText)); }, 60000);
	child.once('error', reject);
	child.stderr.on('data', data => { errorText += data; });
	replyLines(child.stdout).on('data', data => {
		pending += data;
		let end;
		while ((end = pending.indexOf('\n')) >= 0) {
			const line = pending.slice(0, end); pending = pending.slice(end + 1);
			if (!line.trim()) continue;
			try {
				const state = JSON.parse(line);
				assert.equal(state.faulted, false, JSON.stringify(state.failure));
				for (const log of state.logs) {
					if (log.startsWith('SSR sample ')) samples.push(log.slice(11).split(' ').map(Number));
					if (log === 'SSR benchmark done') { complete = true; child.stdin.end('quit\n'); }
				}
			} catch (error) { child.kill(); reject(error); }
		}
	});
	child.once('close', code => {
		clearTimeout(timeout);
		try {
			assert.equal(code, 0, errorText); assert.ok(complete, errorText); assert.equal(samples.length, 10);
			const sorted = samples.map(sample => sample[0]).sort((a,b) => a-b);
			resolveResult({packageBytes:binary.length, medianUs:(sorted[4]+sorted[5])/2,
				samplesUs:samples.map(sample=>sample[0]), characters:samples[0][1], chunks:samples[0][2],
				note:'Desktop LLVM O2 SSR producer with a bounded sink; excludes network and is not an ESP32 latency measurement.'});
		} catch (error) { reject(error); }
	});
});
await writeFile(join(directory, 'results.json'), JSON.stringify(result,null,'\t')+'\n');
console.log(JSON.stringify(result,null,'\t'));
