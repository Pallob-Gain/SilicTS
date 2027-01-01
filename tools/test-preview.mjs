// SilicTS Windows x64 portable preview integration test.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const bundle = path.resolve(process.argv[2] ?? path.join(root, 'out/preview-win32-x64'));
if (!fs.existsSync(path.join(bundle, 'bin/silicts.exe'))) throw new Error('Run npm run build:preview first.');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'SilicTS test '));
const relocated = path.join(temp, 'Portable \u00e9dition');
const app = path.join(temp, 'Touch \u03a9');
const src = path.join(app, 'src');
const file = name => path.join(app, name);
const read = name => fs.readFileSync(name, 'utf8');
const windows = process.env.SystemRoot;
const privateEnv = {
	SystemRoot: windows, WINDIR: windows, PATH: path.join(windows, 'System32'),
	TEMP: temp, TMP: temp, USERPROFILE: temp, APPDATA: temp, LOCALAPPDATA: temp,
	SILICTS_HOME: path.join(temp, 'empty'), SILICTS_TOOLCHAIN: 'invalid',
	NODE_OPTIONS: '--this-should-not-be-read', NODE_PATH: temp, UVM_LVGL_SOURCE: temp, GTK_PATH: temp,
};

function run(cwd, args, { install = bundle, fails = false, source = false } = {}) {
	const proc = spawnSync(path.join(install, 'bin/silicts.exe'), [...args, '--offline', '--json'], {
		cwd, env: source ? process.env : privateEnv, encoding: 'utf8', timeout: 120000, windowsHide: true,
	});
	if (proc.error) throw proc.error;
	assert.equal(proc.status === 0, !fails, args.join(' ') + '\n' + proc.stderr + proc.stdout);
	const reply = JSON.parse(proc.stdout);
	assert.equal(reply.protocolVersion, 1);
	assert.ok(reply.requestId);
	assert.equal(reply.status, fails ? 'error' : 'ok');
	return reply;
}

function snapshot(dir) {
	return fs.readdirSync(dir, { recursive: true }).sort().map(file => [file, fs.lstatSync(path.join(dir, file)).mtimeMs]);
}

function checkEditor() {
	const config = ts.readConfigFile(file('tsconfig.json'), ts.sys.readFile);
	assert.ok(!config.error);
	const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, app);
	assert.equal(parsed.errors.length, 0);
	const program = ts.createProgram(parsed.fileNames, parsed.options);
	const main = program.getSourceFile(file('src/main.ts'));
	assert.ok(main);
	assert.equal(ts.getPreEmitDiagnostics(program).length, 0);
	const tasks = JSON.parse(read(file('.vscode/tasks.json'))).tasks;
	const task = tasks.find(t => t.label === 'SilicTS: check');
	assert.equal(task.command, 'silicts');
	assert.equal(run(app, task.args).entry, 'src/main.ts');
}

try {
	const before = snapshot(bundle);
	const license = read(path.join(root, 'LICENSE'));
	assert.equal(read(path.join(bundle, 'engine/LICENSE')), license);
	const doctor = run(temp, ['doctor']);

	assert.ok(doctor.installation.files > 0);
	assert.equal(run(temp, ['self', 'list']).toolchain.active.version, doctor.engine.version);
	assert.equal(run(temp, ['update', '--check']).toolchain.action, 'update');
	assert.ok(Array.isArray(run(temp, ['registry', 'search']).packages));
	assert.equal(run(temp, ['cache', 'clean']).cache.dryRun, true);
	const listed = run(temp, ['core', 'list']).cores;
	assert.equal(listed.find(c => c.id === 'esp32s3')?.installed, false);
	assert.equal(run(temp, ['core', 'install', 'esp32s3'], { fails: true }).diagnostics[0].code, 'SIL1501');
	const boards = run(temp, ['targets']).targets;
	assert.ok(boards.some(b => b.id === 'ES3C28P' && b.chip === 'esp32s3' && b.touch && b.display));
	const basic = path.join(temp, 'Console app');
	run(temp, ['new', basic, '--target', 'uvm-esp32s3-reference']);
	assert.ok(!fs.existsSync(path.join(basic, 'src/app.tsx')));
	assert.equal(run(basic, ['build'], { fails: true }).diagnostics[0].code, 'SIL1501');
	assert.equal(run(basic, ['upload'], { fails: true }).diagnostics[0].code, 'SIL1005');
	assert.equal(run(basic, ['monitor'], { fails: true }).diagnostics[0].code, 'SIL1005');
	assert.equal(run(basic, ['check']).artifacts.target, 'uvm-esp32s3-reference');
	const created = run(temp, ['new', path.basename(app)]);
	assert.equal(read(file('LICENSE-SilicTS.txt')), license);
	assert.equal(read(path.join(basic, 'LICENSE-SilicTS.txt')), license);
	assert.equal(created.lock, 'created');
	assert.equal(created.target, 'desktop');
	run(temp, ['new', app], { fails: true });
	const lockFile = file('silicts.lock.json');
	const lock = read(lockFile);
	assert.equal(run(app, ['target', 'ES3C28P']).lock, 'updated');
	assert.equal(run(app, ['check']).artifacts.target, 'ES3C28P');
	assert.equal(run(app, ['target', 'desktop']).previousTarget, 'ES3C28P');
	assert.equal(read(lockFile), lock);
	assert.equal(lock.includes(':' + '\\'), false);
	const external = run(src, ['check']);
	assert.equal(external.projectRoot, app);
	const bytes = fs.readFileSync(external.artifacts.packageFile);
	assert.deepEqual(bytes, fs.readFileSync(run(temp, ['check', '--project', app]).artifacts.packageFile));
	checkEditor();
	const edited = file('src/app.tsx');
	const original = read(edited);
	fs.writeFileSync(edited, 'const broken = ;\n' + original);
	const bad = run(src, ['check'], { fails: true });
	assert.equal(bad.diagnostics[0].file, 'src/app.tsx');
	assert.equal(bad.diagnostics[0].range.start.line, 0);
	assert.equal(bad.diagnostics[0].severity, 'error');
	assert.deepEqual(run(app, ['check'], { fails: true }).diagnostics, bad.diagnostics);
	assert.deepEqual(fs.readFileSync(external.artifacts.packageFile), bytes);
	fs.writeFileSync(edited, original.replace('>Touch Counter<', '>Counter edited<'));
	const { snapshots } = run(src, ['sim', '--headless', '--click', '4']).simulation;
	assert.ok(snapshots[1].widgets.some(w => w.text === 'Counter edited'));
	assert.ok(snapshots[1].widgets.some(w => w.text === '1'));
	const smoke = run(app, ['sim', '--target', 'ES3C28P', '--smoke']);
	assert.equal(smoke.artifacts.target, 'ES3C28P');
	assert.equal(smoke.simulation.action, 'button');
	assert.equal(smoke.simulation.gtkSignalsVerified, true);
	assert.equal(smoke.simulation.resetVerified, true);
	assert.deepEqual(smoke.simulation.logicalDisplay, [320, 240]);
	console.log('Passed portable compilation, editor setup, diagnostics, edit, click and GTK reset.');

	// Export only the public project inputs. Never take local SDK paths or outputs.
	for (const [name, target] of [['buffer', 'uvm-esp32s3-reference'], ['display', 'ES3C28P']]) {
		const from = path.join(root, 'examples', name);
		const folder = path.join(temp, name);
		fs.mkdirSync(folder);
		for (const item of ['silicts.json', 'tsconfig.json', 'src']) {
			fs.cpSync(path.join(from, item), path.join(folder, item), { recursive: true });
		}
		const settings = read(path.join(folder, 'tsconfig.json'));
		assert.equal(run(folder, ['restore']).target, target);
		assert.equal(read(path.join(folder, 'tsconfig.json')), settings);
		assert.equal(run(folder, ['sim', '--headless']).artifacts.target, target);
	}
	console.log('Passed standalone copies of Display and Buffer.');
	const source = run(app, ['--from-source', root, 'check'], { source: true });
	assert.equal(source.mode, 'source');
	assert.notEqual(source.artifacts.packageFile, external.artifacts.packageFile);
	assert.equal(read(lockFile), lock);
	assert.deepEqual(snapshot(bundle), before);
	fs.writeFileSync(lockFile, '{}');
	assert.equal(run(app, ['restore', '--locked'], { fails: true }).diagnostics[0].code, 'SIL1104');
	assert.equal(read(lockFile), '{}');
	fs.unlinkSync(lockFile);
	assert.equal(run(app, ['restore', '--locked'], { fails: true }).diagnostics[0].code, 'SIL1102');
	const previousManifest = read(file('silicts.json'));
	const invalid = JSON.parse(previousManifest);
	invalid.dependencies = { missing: { provider: 'global', version: '1.0.0' } };
	fs.writeFileSync(file('silicts.json'), JSON.stringify(invalid));
	assert.equal(run(app, ['restore'], { fails: true }).status, 'error');
	assert.equal(fs.existsSync(lockFile), false, 'a failed library restore must not publish a partial lock');
	fs.writeFileSync(file('silicts.json'), previousManifest);
	assert.equal(run(app, ['restore']).lock, 'created');
	assert.equal(read(lockFile), lock);

	// Reuse the unchanged project with a second copy of this exact release.
	fs.cpSync(bundle, relocated, { recursive: true });
	const moved = { install: relocated };
	const movedBefore = snapshot(relocated);
	assert.equal(run(src, ['restore', '--locked'], moved).lock, 'matched');
	assert.ok(read(file('.silicts/tsconfig.json')).includes(relocated.replaceAll('\\', '/')));
	assert.equal(run(app, ['sim', '--smoke'], moved).simulation.gtkSignalsVerified, true);
	// Exercise the native SDK through an in-memory stream after relocating.
	// No socket, user credentials, external API or microphone is involved.
	fs.writeFileSync(file('src/main.ts'), `import { open } from '@silicts/websocket/client';
const stream = {
	read: async (maxBytes?: int, timeoutMs?: int) => Buffer.alloc(0),
	write: async <T extends NativeNumeric = int>(data: string | Buffer, wait?: T): Promise<void> => {
		if (typeof data === 'string' && data.startsWith('GET / HTTP/1.1')) console.log('native handshake');
		throw new Error('stop here');
	},
	close: async () => {},
};
try { await open(stream, 'localhost'); } catch { console.log('offline'); }
`);
	const ws = run(app, ['sim', '--headless'], moved);
	assert.ok(ws.simulation.snapshots.some(frame => frame.logs.includes('native handshake')));
	assert.deepEqual(snapshot(relocated), movedBefore);
	run(relocated, ['new', 'nested'], { ...moved, fails: true });
	assert.equal(read(lockFile), lock);
	// Exercise the real manager in a fresh per-user tree without changing the
	// developer's installation or making a network request.
	const programs = path.join(temp, 'Programs/SilicTS/releases');
	fs.mkdirSync(programs, { recursive: true });
	const install = path.join(programs, doctor.engine.version);
	fs.renameSync(relocated, install);
	try {
		assert.equal(run(temp, ['self', 'list'], { install }).toolchain.installed.length, 1);
		assert.equal(run(temp, ['self', 'use', doctor.engine.version], { install }).toolchain.active.digest, doctor.engine.digest);
		assert.equal(run(src, ['restore', '--locked'], { install }).lock, 'matched');
		assert.match(run(temp, ['uninstall'], { install }).toolchain.message, /silicts-init/);
		assert.equal(read(lockFile), lock);
	} finally { fs.renameSync(install, relocated); }
	fs.unlinkSync(path.join(relocated, 'engine/bin/uvm-simulator.exe'));
	assert.equal(run(temp, ['doctor'], { ...moved, fails: true }).diagnostics[0].code, 'SIL1004');
	const manifest = path.join(relocated, 'engine/preview.json');
	fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(read(manifest)), protocolVersion: 999 }));
	assert.equal(run(src, ['check'], { ...moved, fails: true }).diagnostics[0].code, 'SIL1001');
	console.log('Passed source comparison, lock checks, offline relocation, read-only use, missing component and version mismatch.');
} finally {
	fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
}
