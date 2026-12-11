// SilicTS project-checker contract regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
