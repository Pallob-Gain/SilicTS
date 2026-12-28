// SilicTS project-checker contract regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { checkProject } from '../compiler/source-check.mjs';

function check(source, options = {}, extension = 'ts') {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-project-check-'));
	try {
	 fs.writeFileSync(path.join(directory, 'main.' + extension), source);
	 const project = path.join(directory, 'tsconfig.json');
	 fs.writeFileSync(project, JSON.stringify({
	  compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', ...options },
	  include: ['main.' + extension],
	 }));
	 return checkProject(project);
	} finally {
		assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
		assert.ok(path.basename(directory).startsWith('silicts-project-check-'));
		fs.rmSync(directory, { recursive: true, force: true });
	}
}
test('project checker enforces ordinary and JavaScript diagnostics despite noCheck', () => {
	assert.ok(check('let value: number = "wrong";', { noCheck: true }).some(d => d.code === 2322));
	assert.ok(check('/** @type {number} */ let value = "wrong";', { noCheck: true, checkJs: false }, 'js').some(d => d.code === 2322));
});
test('project checker cannot disable strict nullability or allow top types', () => {
	assert.ok(check('let value: number = null;', { strictNullChecks: false }).some(d => d.code === 2322));
	assert.ok(check('let value: unknown = 1;').some(d => d.code === 98014));
	assert.ok(check('let value: any = 1;').some(d => d.code === 98001));
});
test('project checker shares concrete catch typing in TS and JS', () => {
	for (const extension of ['ts', 'js']) {
	 assert.deepEqual(check('let message = ""; try { throw new Error("x"); } catch (error) { message = error.message; }', {}, extension), []);
	 assert.ok(check('try { throw 123; } catch (error) {}', {}, extension).some(d => d.code === 98015));
	}
});
test('project checker accepts threads with different numbers in one list like the compiler', () => {
	const file = path.resolve('examples/threads.ts'), messages = last => checkProject('tsconfig.json', { entryFile: file, virtualFiles: new Map([[file, `import { Thread } from '@silicts/thread';
		const size = (x: i32): i32 => x + 1, half = (x: f64): f64 => x / 2;
		const list = [Thread.spawn(() => size(1) + size(2)), Thread.spawn(() => half(1))]; for (const item of list) console.log(await item.join());
		${last}`]]) }).filter(d => d.category === ts.DiagnosticCategory.Error).map(d => d.messageText);
	assert.deepEqual(messages(''), []);
	assert.ok(messages('const values: i32[] = [1]; const wrong: f64[] = values; console.log(wrong.length);').length > 0);
});
test('project checker accepts the tags of a web page in JavaScript', () => {
	const file = path.resolve('examples/tags.jsx'), source = `/** @jsxImportSource @silicts/ssr */
/** @param {{ name: string }} props */
function Row(props) { return <p class="row">{props.name}<br /></p>; }
/** @param {{ items: string[] }} props */
export function Page(props) { return <main id="page"><Row name={props.items[0]} /><span>{props.items.length}</span></main>; }
`;
	const messages = text => checkProject('tsconfig.json', { entryFile: file, virtualFiles: new Map([[file, text]]) })
		.filter(d => d.file && path.resolve(d.file.fileName) === file).map(d => d.messageText);
	assert.deepEqual(messages(source), []);
	assert.equal(messages(source.replace('props.items.length', 'props')).length, 1);
});
