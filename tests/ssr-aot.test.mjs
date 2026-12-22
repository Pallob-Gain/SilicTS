// SilicTS interpreter/LLVM streaming HTML conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { app, heading, main, expected, fastWriterChecks } from './ssr-fixtures.mjs';
import { coalescingChecks } from './ssr-coalescing-fixture.mjs';
import { replyLines } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

async function observe(executable, args = []) {
	const process = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	return await new Promise((resolve, reject) => {
		const logs = []; let buffer = '', stderr = '', finished = false, reset = false;
		const timeout = setTimeout(() => { process.kill(); reject(new Error('SSR host timed out: ' + stderr + logs.join('\n'))); }, 45000);
		process.once('error', error => { clearTimeout(timeout); reject(error); });
		process.stderr.on('data', data => { stderr += data; });
		replyLines(process.stdout).on('data', data => {
			buffer += data;
			let index;
			while ((index = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
				if (!line.trim()) continue;
				try {
					const snapshot = JSON.parse(line);
					assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
					logs.push(...snapshot.logs);
					if (snapshot.logs.includes('SSR DONE')) {
						if (!reset) { reset = true; process.stdin.write('reset\n'); }
						else { finished = true; process.stdin.end('dispose\nquit\n'); }
					}
				} catch (error) { clearTimeout(timeout); process.kill(); reject(error); }
			}
		});
		process.once('close', code => {
			clearTimeout(timeout);
			try { assert.ok(finished, stderr); assert.equal(code, 0, stderr); resolve(logs); }
			catch (error) { reject(error); }
		});
	});
}

const tail = `
interface PageProps { title: string; active: boolean; items: string[]; url: string; }
async function checkStream():Promise<void> {
let byteCount = 0, maximum = 0;
const sink = { write: async (text:string):Promise<void> => {
	byteCount += text.length; maximum = Math.max(maximum, text.length);
	await Promise.resolve();
} };
await renderFragment(Large, {}, sink);
console.log('stream', byteCount > 65536, maximum <= 256);
const invalidUrl: PageProps = {title:'x',active:false,items:[],url:'javascript:x'};
try { await render(App, invalidUrl, sink); }
catch (error) { console.log('URL rejected', error instanceof Error); }
}
async function checkBackpressure():Promise<void> {
let resume = ():void => {};
let writes = 0;
const data: PageProps = { title:'old', active:false, items:[], url:'/x' };
const pending = render(App, data, { write: async (text:string):Promise<void> => {
	writes++; if(writes === 1) await new Promise<void>(resolve => { resume = resolve; });
} });
await Promise.resolve(); console.log('blocked', writes === 1);
data.title = 'new'; resume(); await pending;
}
await checkStream(); await checkBackpressure();
console.log('SSR DONE');`;
const large = `/** @jsxImportSource @silicts/ssr */
import { each } from '@silicts/ssr';
/** @param {{}} props */
export function Large(props) { return <main>{each([1,2,3,4,5,6,7,8,9,10], () => <p>${'&amp;&lt;'.repeat(1000)}</p>)}</main>; }`;
// Numeric literals in one branch. After the long name neither the attribute nor
// the child fits, so both also take the ordered path. A component called with
// a live object reads a getter once per use, whether or not the value fits.
const literals = `/** @jsxImportSource @silicts/ssr */
export interface Choice { ok: boolean; name: string; count: i32; }
export function Literals(props: Choice) { return <p title={props.name} data-a={props.ok ? 1 : 'none'} data-b={props.ok && 5} data-c={props.ok ? null : 3}>{props.name}{props.ok ? 1000 : 'none'}{props.ok && 2.5}{props.ok ? null : 3}{props.count}</p>; }
export interface Labelled { readonly label: string; }
export function Label(props: Labelled) { return <p title={props.label}>{props.label}</p>; }`;
const literalCheck = `
const parts: string[] = [], collector = { write: async (text: string): Promise<void> => { parts.push(text); } };
for (const ok of [true, false]) for (const size of [2, 242]) {
	const choice: Choice = { ok, name: 'n'.repeat(size), count: size };
	parts.length = 0;
	await renderFragment(Literals, choice, collector);
	console.log(parts.length, parts.join('').split('n'.repeat(242)).join('long'));
}
class Counter { reads: i32 = 0; size: i32 = 1; get label(): string { this.reads++; return 'x'.repeat(this.size) + this.reads; } }
for (const size of [1, 250]) {
	const counter = new Counter();
	counter.size = size;
	parts.length = 0;
	const template = Label(counter);
	await template(collector);
	console.log(counter.reads, parts.length, parts.join('').split('x'.repeat(250)).join('long'));
}`;
const literalLogs = ['2 <p title="nn" data-a="1" data-b="5">nn10002.52</p>', '5 <p title="long" data-a="1" data-b="5">long10002.5242</p>',
	'2 <p title="nn" data-a="none" data-b="false" data-c="3">nnnone32</p>', '6 <p title="long" data-a="none" data-b="false" data-c="3">longnone3242</p>',
	'2 1 <p title="x1">x2</p>', '2 5 <p title="long1">long2</p>'];

test('LLVM streams request-time JSX with interpreter parity at O0/O2 and reset', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async () => {
	assert.ok(clang, missing);
	await mkdir(join(root, 'out'), { recursive: true });
	const directory = await mkdtemp(join(root, 'out', 'ssr-aot-'));
	const binary = compileSource(`import { Large } from './large'; import { Label, Literals } from './literals'; import type { Choice } from './literals';\n${main}${fastWriterChecks}${coalescingChecks}${literalCheck}${tail}`, {
		fileName: join(directory, 'main.ts'), files: { 'app.jsx': app, 'heading.jsx': heading, 'large.jsx': large, 'literals.tsx': literals }, target: 'desktop',
	});
	const input = join(directory, 'app.uvm'); await writeFile(input, binary);
	let interpreted;
	for (const opt of ['0', '2']) {
		const native = await buildAot({ input, clang, opt, output: join(directory, `app-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`) }, { build: opt === '0', quiet: true });
		interpreted ??= await observe(native.runtime, [input]);
		const logs = await observe(native.output);
		assert.deepEqual(logs, interpreted);
		const once = [expected, ...literalLogs, 'stream true true', 'URL rejected true', 'blocked true', 'SSR DONE'];
		assert.deepEqual(logs, [...once, ...once]);
	}
});
