// SilicTS loose-equality interpreter/native conformance. No project license selected.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root, runtime } from './thread-fixtures.mjs';
import { looseEqualityCases, nativeEqualityCase } from './loose-equality-fixtures.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';

let directory, sequence = 0;
before(() => {
	mkdirSync(join(root, 'out'), { recursive: true });
	directory = mkdtempSync(join(root, 'out', 'loose-equality-'));
});
function oracle(source) {
	const logs = [];
	const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
	runInNewContext(javascript, { console: { log: (...values) => logs.push(values.map(String).join(' ')) } }, { timeout: 10000 });
	return logs;
}
function compile(source) {
	const id = sequence++, input = join(directory, `${id}.uvm`);
	const binary = compileSource(source, { fileName: join(directory, `${id}${source.includes('<Text') ? '.tsx' : '.ts'}`), target: 'desktop' });
	writeFileSync(input, binary);
	return { input, binary, id };
}
function run(executable, args = []) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, input: 'quit\n', encoding: 'latin1', timeout: 30000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: decodeOutput(result.stdout) };
}
function logs(result) {
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => !reply.faulted), JSON.stringify(result.replies));
	return result.replies.flatMap(reply => reply.logs ?? []);
}
for (const fixture of looseEqualityCases) test(`loose equality: ${fixture.name}`, () => {
	const app = compile(fixture.source);
	assert.equal(app.binary.toString('ascii', 0, 4), 'UVMW');
	assert.deepEqual(logs(run(runtime, [app.input])), oracle(fixture.source));
});
test(nativeEqualityCase.name, () => {
	assert.deepEqual(logs(run(runtime, [compile(nativeEqualityCase.source).input])), nativeEqualityCase.logs);
});
test('loose equality has a version gate and strict-only programs retain their earlier package version', () => {
	const app = compile('let value:any=1;console.log(value=="1",value!="2");');
	assert.equal(app.binary.readUInt16LE(4), 32);
	const downgraded = Buffer.from(app.binary);
	downgraded.write('UVMV', 0); downgraded.writeUInt16LE(31, 4); downgraded.writeUInt16LE(31, 6);
	const file = join(directory, 'invalid-v31.uvm'); writeFileSync(file, downgraded);
	const result = spawnSync(runtime, [file], { cwd: root, windowsHide: true, input: 'quit\n', encoding: 'latin1', timeout: 10000 });
	assert.equal(result.error, undefined);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr + result.stdout, /invalid instruction/);
	const strict = compile('let left=1;let right=1;console.log(left===right,left!==right);');
	assert.equal(strict.binary.readUInt16LE(4), 26);
	assert.deepEqual(logs(run(runtime, [strict.input])), ['true false']);
});
test('proven scalar UI equality is pure while asserted mutable values cannot invoke coercion in bindings', () => {
	const prefix = `import {createDisplay} from '@silicts/display';import {render,View,Text,state} from '@silicts/ui';`;
	const app = compile(prefix + `function App(){const count=state(0);return <View style={{width:(1 as any)=='1'?120:80}}><Text>{count.value==0?'zero':'nonzero'}</Text><Text>{count.value!=null?'present':'absent'}</Text></View>;}render(App,{display:createDisplay()});`);
	assert.equal(app.binary.readUInt16LE(4), 37);
	const result = run(runtime, [app.input]);
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => !reply.faulted), JSON.stringify(result.replies));
	assert.match(JSON.stringify(result.replies), /zero/);
	assert.throws(() => compile(prefix + `let value:any={valueOf(){return 0;}};function App(){return <Text>{(value as number)==0?'zero':'nonzero'}</Text>;}render(App,{display:createDisplay()});`), /[Rr]eactive|[Pp]ure|mutable|[Ee]ffect/);
});

const asyncSource = `let calls=0;const value:any={valueOf(){calls++;return 3;}};
	async function check(){await Promise.resolve();console.log('async',value==3,calls);const bad:any={valueOf(){throw 'coercion';}};return bad==0;}
	check().then(()=>console.log('unexpected'),error=>console.log('rejected',error)).finally(()=>console.log('equality done'));`;
const asyncLogs = ['async true 1', 'rejected coercion', 'equality done'];
async function observe(executable, args) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	let buffer = '', stderr = '', closed = false, finished = false;
	const output = [];
	try {
		await new Promise((resolve, reject) => {
			const timeout = setTimeout(() => { child.kill(); reject(new Error(`Loose equality async timed out: ${stderr}`)); }, 15000);
			child.once('error', error => { clearTimeout(timeout); reject(error); });
			child.stderr.on('data', bytes => { stderr += bytes; });
			replyLines(child.stdout).on('data', bytes => {
				buffer += bytes;
				let end;
				while ((end = buffer.indexOf('\n')) >= 0) {
					const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
					if (!line) continue;
					try {
						const reply = JSON.parse(line); assert.equal(reply.faulted, false, JSON.stringify(reply.failure));
						output.push(...reply.logs);
						if (reply.logs.includes('equality done') && !finished) { finished = true; child.stdin.end('quit\n'); }
					} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
				}
			});
			child.once('close', code => { closed = true; clearTimeout(timeout); try { assert.equal(code, 0, stderr); assert.ok(finished, stderr); resolve(); } catch (error) { reject(error); } });
		});
		return output;
	} finally { if (!closed) { child.kill(); await new Promise(resolve => child.once('close', resolve)); } }
}
test('loose equality invokes hooks after await and rejects the enclosing async function', async () => {
	assert.deepEqual(await observe(runtime, [compile(asyncSource).input]), asyncLogs);
});

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('LLVM O0/O2 loose equality matches JavaScript and interpreter effects, budgets and async rejection', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async t => {
	assert.ok(clang, missing);
	let build = true;
	async function native(source, opt) {
		const app = compile(source);
		const result = await buildAot({ input: app.input, output: join(directory, `native-${app.id}${process.platform === 'win32' ? '.exe' : '.native'}`), clang, opt }, { build, quiet: true });
		build = false;
		return { ...app, ...result };
	}
	const combined = [...looseEqualityCases, nativeEqualityCase].map((fixture, id) => `function equalityCase${id}(){${fixture.source}}equalityCase${id}();`).join('\n');
	const expected = [...looseEqualityCases.flatMap(fixture => oracle(fixture.source)), ...nativeEqualityCase.logs];
	for (const opt of ['0', '2']) await t.test(`LLVM O${opt}`, async () => {
		const app = await native(combined, opt);
		const interpreted = run(app.runtime, [app.input]), compiled = run(app.output);
		assert.deepEqual(logs(compiled), expected);
		assert.deepEqual(compiled, interpreted);
		const budget = await native(`let calls=0;const value:any={valueOf(){calls++;return 2;}};console.log(value==2,calls);`, opt);
		const complete = run(budget.runtime, [budget.input]);
		assert.deepEqual(logs(complete), ['true 1']);
		const count = complete.replies[0].metrics.instructions;
		for (let amount = 1; amount <= count + 1; amount++) {
			assert.deepEqual(run(budget.output, ['--budget', String(amount)]), run(budget.runtime, [budget.input, '--budget', String(amount)]), `budget ${amount}, O${opt}`);
		}
		const suspended = await native(asyncSource, opt);
		assert.deepEqual(await observe(suspended.output, []), asyncLogs);
	});
});
