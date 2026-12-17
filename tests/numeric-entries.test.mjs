// SilicTS N1 SDK entry-point checks. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileFileArtifact } from '../compiler/index.mjs';
import { checkProject } from '../compiler/source-check.mjs';
import { previewSdk } from '../tools/numeric-codemod.mjs';

test('project checks and default builds share the machine SDK and project warning policy', t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-n1-entries-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const sdkDirectory = path.join(root, 'preview-sdk');
	for (const [file, source] of previewSdk().files) {
		// Isolate the SDK declarations for the language itself. The complete
		// generated SDK still requires the N1 lowering and migration stages.
		if (!['lib/silicts.d.ts', 'primitives.d.ts', 'json/types.ts'].includes(file)) continue;
		const dest = path.join(sdkDirectory, file);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.writeFileSync(dest, source);
	}
	const entry = path.join(root, 'src', 'main.ts');
	fs.mkdirSync(path.dirname(entry));
	const project = path.join(root, 'tsconfig.json');
	fs.writeFileSync(project, JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'ESNext',
		moduleResolution: 'Bundler' }, files: [entry] }));
	const opts = { sdkDirectory, projectRoot: root, numerics: 'machine', target: 'desktop' };
	const build = () => compileFileArtifact(entry, opts);
	fs.writeFileSync(entry, 'const old:number=1;');
	assert.throws(build, /instead of number/);
	assert.throws(() => compileFileArtifact(entry, { target: 'desktop' }), /instead of number/);
	fs.writeFileSync(entry, 'const invalid:boolean="x"; const old:number=1;');
	assert.ok(checkProject(project, opts).some(d => d.code === 98017));
	assert.throws(build, error => /not assignable/.test(error.message) && /instead of number/.test(error.message));
	fs.writeFileSync(entry, 'const ratio=3/2;');
	fs.writeFileSync(path.join(root, 'silicts.json'), '{"target":"desktop","warningsAsErrors":true}');
	const expected = checkProject(project, opts).filter(d => d.code === 98114);
	assert.equal(expected.length, 1, 'expected one integer quotient warning');
	assert.throws(build, error => error.message.includes(expected[0].messageText));
	assert.throws(() => compileFileArtifact(entry), error => error.message.includes(expected[0].messageText));
	fs.writeFileSync(path.join(root, 'silicts.json'), '{"target":"desktop"}');
	const artifact = build();
	assert.equal(artifact.binary.toString('ascii', 0, 4), 'UVMe');
	assert.deepEqual(artifact.warnings.map(d => d.code), expected.map(d => d.code));
	assert.equal(artifact.warnings[0].file.replaceAll('\\', '/'), entry.replaceAll('\\', '/'));
	assert.equal(artifact.warnings[0].line, 1);
	assert.equal(artifact.warnings[0].column, 13);
	const override = { ...opts, numericWarnings: { 'integer-quotient': 'off' } };
	assert.deepEqual(compileFileArtifact(entry, override).warnings, []);
	assert.ok(!checkProject(project, override).some(d => d.code === 98114));
	fs.writeFileSync(path.join(root, 'silicts.json'), '{"numericWarnings":{"misspelled":"off"}}');
	assert.throws(build, /Unknown numeric warning category misspelled/);
	assert.ok(checkProject(project, opts).some(d => d.code === 98027));
	assert.throws(() => compileFileArtifact(entry, { target: 'desktop' }), /Unknown numeric warning category misspelled/);
});
