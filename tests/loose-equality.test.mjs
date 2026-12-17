// SilicTS loose-equality interpreter/native conformance. No project license selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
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
	assert.equal(app.binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.deepEqual(logs(run(runtime, [app.input])), oracle(fixture.source));
});
test(nativeEqualityCase.name, () => {
	assert.throws(() => compile('function illegal(a:u8|i8){return a==a;}'), /A union cannot contain multiple machine number types/);
	assert.deepEqual(logs(run(runtime, [compile(nativeEqualityCase.source).input])), nativeEqualityCase.logs);
});
test('loose and strict equality require the current package version', () => {
	const app = compile('function compare(value:int|string){console.log(value=="1",value!="2");}compare(1);');
	assert.equal(app.binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	const downgraded = Buffer.from(app.binary);
	downgraded.write('UVMV', 0); downgraded.writeUInt16LE(31, 4); downgraded.writeUInt16LE(31, 6);
	const file = join(directory, 'invalid-v31.uvm'); writeFileSync(file, downgraded);
	const result = spawnSync(runtime, [file], { cwd: root, windowsHide: true, input: 'quit\n', encoding: 'latin1', timeout: 10000 });
	assert.equal(result.error, undefined);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr + result.stdout, new RegExp(`invalid package magic: expected UVM${CURRENT_PACKAGE_VERSION}, rebuild from source`));
	const strict = compile('let left=1;let right=1;console.log(left===right,left!==right);');
	assert.equal(strict.binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	assert.deepEqual(logs(run(runtime, [strict.input])), ['true false']);
});
test('proven scalar UI equality is pure while asserted mutable values cannot invoke coercion in bindings', () => {
	const prefix = `import {createDisplay} from '@silicts/display';import {render,View,Text,state} from '@silicts/ui';`;
	const app = compile(prefix + `function App(){const count=state(0);return <View style={{width:1==1?120:80}}><Text>{count.value==0?'zero':'nonzero'}</Text><Text>{count.value!=null?'present':'absent'}</Text></View>;}render(App,{display:createDisplay()});`);
	assert.equal(app.binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	const result = run(runtime, [app.input]);
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => !reply.faulted), JSON.stringify(result.replies));
	assert.match(JSON.stringify(result.replies), /zero/);
	assert.throws(() => compile(prefix + `let value:any={valueOf(){return 0;}};function App(){return <Text>{(value as number)==0?'zero':'nonzero'}</Text>;}render(App,{display:createDisplay()});`), /any is not supported/);
	assert.throws(() => compile(prefix + `
		function coerce(value:int|{valueOf():int}){return value==0;}
		function App(){return <Text>{coerce({valueOf(){return 0;}})?'zero':'nonzero'}</Text>;}
		render(App,{display:createDisplay()});
	`), /Reactive bindings cannot access mutable objects/);
});

const asyncSource = `function equal(a:int|{valueOf():int},b:int|{valueOf():int}){return a==b;}let calls=0;const value={valueOf(){calls++;return 3;}};
	async function check(){await Promise.resolve();console.log('async',equal(value,3),calls);const bad={valueOf():int{throw new Error('coercion');}};return equal(bad,0);}
	check().then(()=>console.log('unexpected'),error=>console.log('rejected',error.message)).finally(()=>console.log('equality done'));`;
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


// Keep type-only fixture declarations at module scope: runtime functions cannot
// contain these declarations in SilicTS. Prefix only type names so each case's
// runtime locals, closures and effect order stay isolated in its own function.
function combinedFixtureSource(fixtures) {
	const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
	return fixtures.map((fixture, id) => {
		const unit = ts.createSourceFile('equality-fixture.ts', fixture.source, ts.ScriptTarget.Latest, true);
		const isType = node => ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node);
		const names = new Map(unit.statements.filter(isType).map(node => [node.name.text, 'EqualityCase' + id + '_' + node.name.text]));
		const result = ts.transform(unit, [context => source => {
			const visit = node => {
				if (ts.isIdentifier(node) && names.has(node.text)) {
					const parent = node.parent;
					if (isType(parent) && parent.name === node ||
						ts.isTypeReferenceNode(parent) && parent.typeName === node ||
						ts.isExpressionWithTypeArguments(parent) && parent.expression === node)
						return ts.factory.createIdentifier(names.get(node.text));
				}
				return ts.visitEachChild(node, visit, context);
			};
			return ts.visitNode(source, visit);
		}]);
		try {
			const transformed = result.transformed[0], types = [], body = [];
			for (const statement of transformed.statements) {
				const text = printer.printNode(ts.EmitHint.Unspecified, statement, transformed);
				(isType(statement) ? types : body).push(text);
			}
			return types.join('\n') + '\nfunction equalityCase' + id + '(){\n' + body.join('\n') + '\n}\nequalityCase' + id + '();';
		} finally { result.dispose(); }
	}).join('\n');
}
test('combined loose equality native fixtures compile before LLVM', () => {
	compile(combinedFixtureSource([...looseEqualityCases, nativeEqualityCase]));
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
	const combined = combinedFixtureSource([...looseEqualityCases, nativeEqualityCase]);
	const expected = [...looseEqualityCases.flatMap(fixture => oracle(fixture.source)), ...nativeEqualityCase.logs];
	for (const opt of ['0', '2']) await t.test(`LLVM O${opt}`, async () => {
		const app = await native(combined, opt);
		const interpreted = run(app.runtime, [app.input]), compiled = run(app.output);
		assert.deepEqual(logs(compiled), expected);
		assert.deepEqual(compiled, interpreted);
		const budget = await native(`function equal(a:int|{valueOf():int},b:int|{valueOf():int}){return a==b;}let calls=0;const value={valueOf(){calls++;return 2;}};console.log(equal(value,2),calls);`, opt);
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

test('loose equality rejects top types, sparse arrays, arbitrary throws and prototype rewiring before lowering', () => {
 for (const source of [
  'const value:any=1;console.log(value==2);',
  'const value:unknown=1;console.log(value==2);',
  "throw 'not an Error';",
  'const values=[1,,3];console.log(values);',
  'const value={};Object.setPrototypeOf(value,null);console.log(value);',
  'const value=Object.create({valueOf(){return 4;}});console.log(value);',
 ]) assert.throws(()=>compile(source),/any|unknown|Error|[Ss]parse|[Hh]ole|prototype|setPrototypeOf|Object.create|parameter of type 'null'/);
});
