// SilicTS concrete Error protocol: representation and identity parity.
// Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { replyLines } from '../tools/protocol.mjs';
import { packageSections } from './package-sections.mjs';

const root = resolve(import.meta.dirname, '..'), output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'error-protocol-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });

async function compare(source, expectedLogs) {
	const complete = 'ERROR_PROTOCOL_DONE', full = source + `\nconsole.log('${complete}');`;
	if (!expectedLogs) {
		const javascript = ts.transpileModule(full, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
		const oracle = spawnSync(process.execPath, ['--input-type=module', '--eval', javascript], { encoding: 'utf8', timeout: 10000, windowsHide: true });
		assert.equal(oracle.status, 0, oracle.stderr);
		expectedLogs = oracle.stdout.trimEnd().split(/\r?\n/);
	} else expectedLogs = [...expectedLogs, complete];
	const file = join(temporary, `case-${sequence++}.uvm`), binary = compileSource(full, { fileName: file + '.ts' });
	writeFileSync(file, binary);
	const child = spawn(runtime, [file], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const logs = [];
	let pending = '', stderr = '', completed = false;
	await new Promise((resolve, reject) => {
		const timeout = setTimeout(() => { child.kill(); reject(new Error(`Timed out: ${logs.join('\n')}\n${stderr}`)); }, 15000);
		child.on('error', error => { clearTimeout(timeout); reject(error); });
		child.stderr.on('data', chunk => { stderr += chunk; });
		replyLines(child.stdout).on('data', chunk => {
			pending += chunk;
			let end;
			while ((end = pending.indexOf('\n')) >= 0) {
				const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1);
				if (!line) continue;
				try {
					const reply = JSON.parse(line);
					assert.equal(reply.faulted, false, line); logs.push(...reply.logs);
					if (reply.logs.includes(complete)) { completed = true; child.stdin.end('quit\n'); }
				} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
			}
		});
		child.once('close', code => { clearTimeout(timeout); try { assert.equal(code, 0, stderr); assert.ok(completed, stderr); resolve(); } catch (error) { reject(error); } });
	});
	assert.deepEqual(logs, expectedLogs);
	return binary;
}

test('Error-typed reads retain structural fields and accessor receiver behavior', () => compare(`
	class FsFailure { readonly name='FsFailure'; constructor(readonly code:string, readonly message:string) {} }
	function describe(error:Error){ return error.name+':'+error.message; }
	const failure=new FsFailure('EIO','read failed');
	console.log(describe(failure), failure instanceof FsFailure, failure.code);
	let reads=0;
	const accessor={get name(){reads++;return 'GetterFailure';},get message(){reads++;return 'getter message';}};
	console.log(describe(accessor),reads,describe(new Error('native')));
	class GetterFailure { readonly name='ClassGetterFailure'; get message(){reads++;return 'class getter';} }
	console.log(describe(new GetterFailure()),reads);
`));

test('direct builtin Error construction and immutable aliases retain dedicated property opcodes', async () => {
	const binary = await compare(`const original=new Error('native'),alias=original;console.log(alias.name,alias.message,new Error('direct').message);`);
	let offset = packageSections(binary).functions, count = binary.readUInt16LE(offset); offset += 2;
	const opcodes = [];
	for (let index = 0; index < count; index++) {
		const instructions = binary.readUInt32LE(offset + 4); offset += 8;
		for (let pc = 0; pc < instructions; pc++) opcodes.push(binary[offset + pc * 8]);
		offset += instructions * 8;
	}
	assert.equal(opcodes.filter(opcode => opcode === 24).length, 2);
	assert.equal(opcodes.filter(opcode => opcode === 25).length, 1);
});

test('catch and Promise rejection preserve the original concrete failure identity', () => compare(`
	class HttpFailure { readonly name='HttpFailure'; constructor(readonly status:number,readonly message:string){} }
	const failure=new HttpFailure(503,'offline');
	function describe(error:Error){return error.name+':'+error.message;}
	try{throw failure;}catch(error){console.log(error===failure,error instanceof HttpFailure,describe(error));}
	const caught=await Promise.reject(failure).catch(error=>{console.log(error===failure,error instanceof HttpFailure,describe(error));return error;});
	console.log(caught===failure,describe(caught));
	try{await Promise.any([Promise.reject(failure),Promise.reject(new Error('second'))]);}
	catch(error){if(error instanceof AggregateError){console.log(error.name,error.errors.length,error.errors[0]===failure,describe(error.errors[0]),describe(error.errors[1]));}else throw error;}
`));

test('the Error protocol rejects non-error producers and AggregateError fabrication', () => {
	for (const [source, message] of [
		[`throw 'untyped';`, /Error|exception protocol/],
		[`Promise.reject();`, /argument|Error/],
		[`Promise.reject('untyped');`, /Error|exception protocol/],
		[`new Promise<void>((resolve,reject)=>reject());`, /argument|Error/],
		[`new AggregateError();`, /abstract|construct/],
		[`const failure:AggregateError={name:'AggregateError',message:'fake',errors:[]};console.log(failure.name);`, /genuine|native storage/],
	]) assert.throws(() => compileSource(source, { fileName: join(temporary, `rejected-${sequence++}.ts`) }), message);
});

test('SDK filesystem and HTTP failures satisfy Error without losing class identity', () => compare(`
	import {FsError,failure} from '../../sdk/fs/validation';
	import {HttpError} from '../../sdk/http/encoding';
	function describe(error:Error){return error.name+':'+error.message;}
	const fs=new FsError('EIO','disk'),http=new HttpError(503,'server');
	console.log(describe(fs),failure(fs)===fs,fs instanceof FsError);
	console.log(describe(http),http.status,http instanceof HttpError);
	const missing=failure(new Error('ENOENT: missing'));
	console.log(missing.code,missing.message,missing instanceof FsError);
`, ['FsError:disk true true','HttpError:server 503 true','ENOENT missing true']));

test('JavaScript catch projection preserves bytecode and cannot invent record provenance', () => {
	const source = `try{throw new Error('x')}catch(error){const text=error.message;}`;
	const typescript = compileSource(source, { fileName: join(temporary, 'projection.ts') });
	const javascript = compileSource(source, { fileName: join(temporary, 'projection.js') });
	assert.deepEqual(javascript, typescript);
	assert.throws(() => compileSource(`try{throw new Error('x')}catch(error){const copied={...error};}`, {
		fileName: join(temporary, 'projection-copy.js'),
	}), /own|record|provenance/);
});
