// SilicTS machine numeric settings tests. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { readNumericConfig } from '../compiler/numeric-config.mjs';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-numeric-policy-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const local = path.join(root, 'src');
	fs.mkdirSync(path.join(local, 'nested'), { recursive: true });
	const entry = path.join(local, 'nested', 'main.ts');
	return { root, local, entry,
		config: (dir, settings) => fs.writeFileSync(path.join(dir, 'silicts.json'),
			typeof settings === 'string' ? settings : JSON.stringify(settings)),
	};
}

test('nearest numeric config wins within the project and invocation overrides are isolated', t => {
	const { root, local, entry, config } = fixture(t);
	config(root, { target: 'desktop', numericWarnings: { 'write-back': 'error' } });
	assert.equal(readNumericConfig(entry, local).configFile, undefined);
	assert.equal(readNumericConfig(entry, root).target, 'desktop');
	config(local, { target: 'ES3C28P', entries: ['nested/main.ts', 'other.ts'],
		numericWarnings: { default: 'off', constant: 'warn' }, warningsAsErrors: true });
	const first = readNumericConfig(entry, root, { numericWarnings: { default: 'warn' }, warningsAsErrors: false });
	assert.deepEqual(first.diagnostics, []);
	assert.equal(first.configFile, path.join(local, 'silicts.json'));
	assert.equal(first.target, 'ES3C28P');
	assert.equal(first.warningsAsErrors, false);
	assert.deepEqual(first.entries, [entry, path.join(local, 'other.ts')]);
	assert.deepEqual(first.numericWarnings, { default: 'warn', constant: 'warn' });
	const second = readNumericConfig(entry, root);
	assert.equal(second.warningsAsErrors, true);
	assert.deepEqual(second.numericWarnings, { default: 'off', constant: 'warn' });
});

test('configuration typos are source errors and never become warning categories', t => {
	const { root, entry, config } = fixture(t);
	config(root, '{"numericWarnings":{"__proto__":"off","writeBack":"warn","constant":"maybe"},"warningsAsErrors":1}');
	const result = readNumericConfig(entry, root);
	assert.deepEqual(result.numericWarnings, {});
	assert.deepEqual(result.diagnostics.map(d => d.file.text.slice(d.start, d.start + d.length)),
		['"__proto__"', '"writeBack"', '"constant"', '1']);
	for (const d of result.diagnostics) {
		assert.equal(d.category, ts.DiagnosticCategory.Error);
		assert.equal(d.code, 98027);
	}
});

test('invalid or duplicate settings cannot silently fall back to another configuration', t => {
	const { root, local, entry, config } = fixture(t);
	config(root, { warningsAsErrors: true });
	for (const value of ['{', 'null', '{"numericWarnings":{"default":"warn","default":"off"}}',
		'{"numericWarnings":null}', '{"entries":["../../main.ts"]}', '{"warningsAsErrors":true,}']) {
		config(local, value);
		const result = readNumericConfig(entry, root);
		assert.equal(result.configFile, path.join(local, 'silicts.json'));
		assert.ok(result.diagnostics.length > 0);
	}
	assert.ok(readNumericConfig(path.resolve(root, '../outside.ts'), root).diagnostics.length);
});
