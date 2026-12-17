// SilicTS labelled-loop and async-from-sync LLVM conformance. Project license not selected.
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { cases as collectionCases, marker } from './labelled-async-loops-fixtures.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

async function execute(executable, args = []) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const snapshots = []; let pending = '', stderr = '', runs = 0;
	await new Promise((resolve, reject) => {
		const timeout = setTimeout(() => { child.kill(); reject(new Error(`Labelled-loop execution timed out: ${stderr}`)); }, 20000);
		child.once('error', error => { clearTimeout(timeout); reject(error); });
		child.stderr.on('data', data => { stderr += data; });
		replyLines(child.stdout).on('data', data => {
			pending += data; let end;
			while ((end = pending.indexOf('\n')) >= 0) {
				const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1); if (!line) continue;
				try {
					const snapshot = JSON.parse(line); snapshots.push(snapshot); assert.equal(snapshot.faulted, false, line);
					if (snapshot.logs.includes(marker)) {
						runs++;
						if (runs === 1) child.stdin.write('reset\n');
						else if (runs === 2) child.stdin.write('dispose\nreset\n');
						else child.stdin.end('quit\n');
					}
				} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
			}
		});
		child.once('close', code => {
			clearTimeout(timeout);
			try { assert.equal(code, 0, stderr); assert.equal(runs, 3); resolve(); } catch (error) { reject(error); }
		});
	});
	return snapshots;
}

test('for-await rejects sparse input and non-Error rejection and throw payloads', () => {
	for (const [source, message] of [
		['for await (const value of [1,,3]) console.log(value);', /Sparse array literals/],
		["for await (const value of [Promise.reject('no')]) console.log(value);", /Error|exception protocol/],
		['for await (const value of [1]) throw value;', /Error|exception protocol/],
	]) assert.throws(() => compileSource(source, { fileName: 'invalid-for-await.ts' }), message);
});

test('LLVM labelled exits and async-from-sync iteration match Node and the interpreter at O0/O2', {
	// Native builds/linking can exceed ten minutes under full-suite contention;
	// individual oracle and runtime execution deadlines remain unchanged.
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 1200000,
}, async context => {
	assert.ok(clang, missing);
	await mkdir(join(root, 'out'), { recursive: true });
	const directory = await mkdtemp(join(root, 'out', 'labelled-async-loops-aot-'));
	let built = false;

	for (const [index, fixture] of collectionCases.entries()) await context.test(fixture.name, async () => {
		const source = `${fixture.source}\nconsole.log('${marker}');`;
		const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
		const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', javascript], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
		assert.equal(oracle.status, 0, oracle.stderr);
		const expected = oracle.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
		const binary = compileSource(source, { fileName: join(directory, `case-${index}.ts`) });
		assert.equal(binary.readUInt16LE(4),CURRENT_PACKAGE_VERSION);
		const input = join(directory, `case-${index}.uvm`); await writeFile(input, binary);
		for (const opt of ['0', '2']) {
			const stem = join(directory, `case-${index}-${opt}`), ir = `${stem}.ll`;
			const app = await buildAot({ input, output: `${stem}${process.platform === 'win32' ? '.exe' : '.native'}`, clang, opt, emitIr: ir }, { build: !built, quiet: true });
			built = true;
			const interpreted = await execute(app.runtime, [input]);
			const native = await execute(app.output);
			assert.deepEqual(native, interpreted, `native/interpreter snapshot mismatch at O${opt}`);
			assert.deepEqual(native.flatMap(snapshot => snapshot.logs), [...expected, ...expected, ...expected]);
			if (!fixture.source.includes('for await')) for (const budget of [1, 100]) {
				const run = (executable, args) => spawnSync(executable, [...args, '--budget', String(budget)], { cwd: root, encoding: 'latin1', windowsHide: true, timeout: 10000, input: 'quit\n' });
				const reference = run(app.runtime, [input]), compiled = run(app.output, []);
				assert.equal(reference.status, 1, reference.stderr); assert.equal(compiled.status, 1, compiled.stderr);
				const referenceSnapshots = decodeOutput(reference.stdout);
				const nativeSnapshots = decodeOutput(compiled.stdout);
				assert.deepEqual(nativeSnapshots, referenceSnapshots, `instruction budget ${budget} at O${opt}`);
				assert.equal(nativeSnapshots[0].failure.kind, 'runtime');
				assert.match(nativeSnapshots[0].failure.message, /instruction budget/);
			}

			const code = await readFile(ir, 'utf8');
			if (fixture.source.includes('for await')) assert.match(code, /@uvm_aot_await/);
			assert.doesNotMatch(code, /@uvm_aot_interpret|@uvm_aot_dispatch/);
		}
	});
});
