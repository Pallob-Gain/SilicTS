// SilicTS offline example checks. Project license not selected.
// Compile only by default. --simulate-callback also runs the trusted Native Callback example.
import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { findClang } from './clang.mjs';
import { listWorkspaceMembers, readProject } from '../compiler/numeric-config.mjs';
import { appBuildInputs } from '../compiler/project-identity.mjs';

const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'out/preview-win32-x64/bin/silicts.exe');
const native = new Map([
	['native-callback', ['bind', 'library.h', '--name', 'native-callback', '--source', 'library.cpp',
		'--target', 'esp32s3', '--target', 'host', '--sync-callback', 'twice', '--sync-callback', 'visitSamples', '--platform-needs', 'none']],
	['native-library', ['bind', 'library.h', '--name', 'native-example', '--source', 'library.cpp', '--target', 'esp32s3']],
	['native-numbers', ['bind', 'library.h', '--name', 'native-numbers', '--source', 'library.cpp', '--target', 'esp32s3', '--target', 'host']],
	['tft-espi', ['add', 'arduino', 'TFT_eSPI', '--version', '2.5.43']],
]);

function check(app, bindings) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'SilicTS export '));
	try {
		const folder = path.join(temp, app.name);
		const home = path.join(temp, 'home');
		const env = { ...process.env, SILICTS_HOME: home };
		if (bindings && app.name !== 'tft-espi') env.UVM_CLANG = findClang();
		const execute = args => execFileSync(cli, args, { env,
			cwd: folder, encoding: 'utf8', windowsHide: true, timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'],
		});
		const run = args => JSON.parse(execute([...args, '--offline', '--json']));
		// Use app inputs only. No private settings, generated editor state or sibling sources.
		fs.mkdirSync(folder);
		for (const item of ['src', 'public', 'assets', 'library.cpp', 'library.h', 'silicts.json',
			'tsconfig.json', 'config.example.ts', 'config.d.ts', '.gitignore']) {
			const file = path.join(app.root, item);
			if (fs.existsSync(file)) fs.cpSync(file, path.join(folder, item), { recursive: true });
		}
		if (fs.existsSync(path.join(folder, 'config.example.ts')))
			fs.copyFileSync(path.join(folder, 'config.example.ts'), path.join(folder, 'config.ts'));
		// An enclosing checkout's native settings must never affect a portable app.
		fs.writeFileSync(path.join(temp, 'uvm.lock.json'), 'invalid parent settings');
		assert.equal(run(['restore']).lock, 'created');
		if (bindings) {
			// Seed only verified public downloads in a disposable library home.
			if (app.name === 'tft-espi') {
				for (const name of ['library_index.json.gz', 'arduino/tft-espi/2.5.43/source.zip']) {
					const from = path.join(root, '.cache/libraries', name);
					const to = path.join(home, 'cache/downloads/libraries', name);
					fs.mkdirSync(path.dirname(to), { recursive: true });
					fs.copyFileSync(from, to);
				}
			}
			const command = native.get(app.name);
			assert.equal(run(command).native.scope, 'project');
			const local = run(['check']);
			const library = local.artifacts.imports[0].split('.')[1];
			fs.rmSync(path.join(folder, '.silicts'), { recursive: true });
			run(['restore', '--locked']);
			assert.deepEqual(run(['check']).artifacts.imports, local.artifacts.imports);
			// Global installation cannot mutate the local selection.
			const global = run([...command, '-g']).native;
			assert.equal(global.libraries[0].id, library);
			assert.equal(run(['library', 'list']).native.scope, 'project');
			run(['remove', library]);
			run(['library', 'use', library]);
			assert.deepEqual(run(['check']).artifacts.imports, local.artifacts.imports);
		}
		if (simulateCallback) {
			const simulation = run(['sim', '--headless']).simulation;
			const lines = simulation.snapshots.flatMap(frame => frame.logs);
			assert.ok(lines.includes('Result: 16') && lines.includes('Sample total: 5'), JSON.stringify(lines));
			console.log('Global callback simulation verified', lines);
		}
		const result = run(['check']);
		assert.equal(result.artifacts.target, app.target);
		assert.equal(result.entry, path.relative(app.root, appBuildInputs(app).entry).replaceAll('\\', '/'));
		assert.ok(result.artifacts.bytes > 0);
		console.log(app.name, result.target, result.mode, 'ok');
	} finally {
		fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
	}
}

const simulateCallback = process.argv.includes('--simulate-callback');
const onlyNative = process.argv.includes('--native-only') || simulateCallback;
const withNative = onlyNative || process.argv.includes('--native');
const files = listWorkspaceMembers(readProject(root, { explicit: true }));
const failures = [];
for (const file of files) {
	const app = readProject(file);
	const bindings = native.has(app.name);
	if (simulateCallback && app.name !== 'native-callback') continue;
	if (onlyNative && !bindings) continue;
	if (bindings && !withNative) {
		console.log(app.name, 'requires native bindings (use --native with development prerequisites)');
		continue;
	}
	try { check(app, bindings); }
	catch (error) {
		console.error(app.name, String(error.stdout || error.message).slice(-2000));
		failures.push(app.name);
	}
}
if (failures.length) throw new Error('Failed projects: ' + failures.join(', '));
