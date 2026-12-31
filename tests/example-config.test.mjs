// SilicTS fresh-checkout example type-checking. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import ts from 'typescript';
import { installExceptionTypeProjection } from '../compiler/exception-types.mjs';

test('example type-checks need no private Wi-Fi configuration, while builds prefer the real source', () => {
	const root = resolve(import.meta.dirname, '..');
	const configFile = join(root, 'tsconfig.json');
	const entries = ['wifi-server/src/main.ts', 'udp/src/main.ts', 'music/src/main.tsx', 'voice-assistant/src/main.tsx']
		.map(file => join(root, 'examples', file));
	const privateFiles = new Set(entries.map(entry => resolve(entry, '../../config.ts').toLowerCase()));
	const privatePath = path => privateFiles.has(resolve(path).toLowerCase());
	const config = ts.readConfigFile(configFile, ts.sys.readFile);
	assert.equal(config.error, undefined);
	const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
	const host = ts.createCompilerHost(parsed.options);
	const readFile = host.readFile, fileExists = host.fileExists, getSourceFile = host.getSourceFile;
	host.readFile = path => privatePath(path) ? undefined : readFile(path);
	host.fileExists = path => !privatePath(path) && fileExists(path);
	host.getSourceFile = (path, ...args) => privatePath(path) ? undefined : getSourceFile(path, ...args);
	installExceptionTypeProjection(host);
	const program = ts.createProgram(parsed.fileNames.filter(path => !privatePath(path)), parsed.options, host);
	const diagnostics = ts.getPreEmitDiagnostics(program);
	assert.deepEqual(diagnostics.map(item => ts.flattenDiagnosticMessageText(item.messageText, '\n')), []);
	for (const entry of entries) {
		const fallback = ts.resolveModuleName('../config', entry, parsed.options, host).resolvedModule;
		assert.equal(resolve(fallback.resolvedFileName), resolve(entry, '../../config.d.ts'));
		// Simulate the presence of config.ts without reading any private files.
		const configured = ts.resolveModuleName('../config', entry, parsed.options, {
			...host, fileExists: path => privatePath(path) || fileExists(path),
		}).resolvedModule;
		assert.equal(resolve(configured.resolvedFileName), resolve(entry, '../../config.ts'));
	}
});
