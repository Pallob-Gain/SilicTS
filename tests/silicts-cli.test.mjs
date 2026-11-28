// SilicTS CLI and native-package compatibility tests for uVM. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { findClang } from '../tools/aot.mjs';
import { bindLibrary } from '../tools/libraries.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

function run(entry, args) {
	const result = spawnSync(process.execPath, [join(root, 'tools', entry), ...args], {
		cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true,
	});
	assert.equal(result.error, undefined);
	return result;
}

function temporary() {
	mkdirSync(output, { recursive: true });
	return mkdtempSync(join(output, 'silicts-cli-'));
}

function remove(directory) {
	assert.equal(dirname(resolve(directory)), output);
	rmSync(directory, { recursive: true, force: true });
}

test('SilicTS and legacy CLI entry points share help and failing-command behavior', () => {
	const canonical = run('silicts.mjs', ['--help']);
	const legacy = run('uvm.mjs', ['--help']);
	assert.equal(canonical.status, 0, canonical.stderr);
	assert.equal(legacy.status, 0, legacy.stderr);
	assert.equal(canonical.stdout, legacy.stdout);
	assert.match(canonical.stdout, /^SilicTS embedded application tools/);
	assert.match(canonical.stdout, /node tools\/silicts\.mjs build/);
	assert.match(canonical.stdout, /legacy node tools\/uvm\.mjs/);
	for (const entry of ['silicts.mjs', 'uvm.mjs']) {
		const result = run(entry, ['not-a-command']);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /^SilicTS: Unknown command: not-a-command/);
	}
});

test('SilicTS and legacy CLI build byte-identical uVM packages', () => {
	const directory = temporary();
	try {
		const source = join(directory, 'main.ts');
		writeFileSync(source, `import {state} from '@silicts/core';
const count=state(0);
for(let i=0;i<4;i++)count.value+=i;
console.log('SilicTS',count.value);
`);
		const binaries = ['silicts.mjs', 'uvm.mjs'].map((entry, index) => {
			const file = join(directory, `${index}.uvm`);
			const result = run(entry, ['build', source, '--target', 'desktop', '-o', file]);
			assert.equal(result.status, 0, result.stderr);
			return readFileSync(file);
		});
		assert.equal(binaries[0].toString('ascii', 0, 3), 'UVM');
		assert.deepEqual(binaries[0], binaries[1]);
	} finally { remove(directory); }
});

test('generated native libraries expose canonical and legacy editor packages with one trusted declaration', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
}, async () => {
	assert.ok(clang, missing);
	const directory = temporary();
	try {
		writeFileSync(join(directory, 'sample.h'), '// SilicTS uVM native fixture. No project license selected.\nint add(int left, int right);\n');
		const manifest = await bindLibrary(directory, { header: 'sample.h', name: 'sample', language: 'c', clang });
		assert.equal(manifest.module, '@silicts-libs/sample');
		const declarations = ['@silicts-libs', '@uvm-libs'].map(scope => {
			const packageDirectory = join(directory, 'node_modules', scope, 'sample');
			const metadata = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8'));
			assert.equal(metadata.name, `${scope}/sample`);
			return resolve(packageDirectory, metadata.types);
		});
		assert.equal(declarations[0], declarations[1]);
		assert.equal(declarations[0], join(manifest.directory, 'index.d.ts'));
		const binaries = ['@silicts-libs', '@uvm-libs'].map(scope => compileSource(
			`import {add} from '${scope}/sample'; console.log(add(2,3));`,
			{ fileName: join(directory, 'main.ts'), target: 'desktop' },
		));
		assert.deepEqual(binaries[0], binaries[1]);
	} finally { remove(directory); }
});
