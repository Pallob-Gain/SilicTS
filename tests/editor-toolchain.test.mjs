// SilicTS Marketplace toolchain management, using temporary local fixtures only. MIT.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import { Readable } from 'node:stream';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import toolchain from '../tools/vscode-extension/toolchain.cjs';

const { createToolchain, latest, defaultRoot, isNewer } = toolchain;
const hash = data => createHash('sha256').update(data).digest('hex');
const installer = Buffer.from('verified installer fixture');
const previous = '0.9.2', current = '0.10.0';
const asset = 'https://release-assets.githubusercontent.com/github-production-release-asset/example';

const ok = bytes => Object.assign(Readable.from([Buffer.from(bytes)]), { statusCode: 200 });
const redirect = location => Object.assign(Readable.from([]), { statusCode: 302, headers: { location } });

function fixture(version) {
	const contents = { 'bin/silicts.exe': 'cli ' + version, 'engine/tools/managed.mjs': 'code ' + version };
	const files = Object.entries(contents).map(([name, data]) => ({ path: name, sha256: hash(data), bytes: data.length }));
	const digest = hash(JSON.stringify(files));
	const pin = { version, inventorySha256: digest, files: files.length, packageVersion: 40, aotAbiVersion: 10,
		bytes: installer.length, sha256: hash(installer) };
	const engine = { version, digest, host: 'win32-x64', packageVersion: pin.packageVersion, aotAbiVersion: pin.aotAbiVersion };
	const reply = { status: 'ok', mode: 'preview', protocolVersion: 1, engine };
	async function unpack(dir) {
		await fs.mkdir(dir);
		for (const [file, data] of Object.entries(contents)) {
			await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
			await fs.writeFile(path.join(dir, file), data, { flag: 'wx' });
		}
		await fs.writeFile(path.join(dir, 'engine/preview.json'), JSON.stringify({ version, digest, files }));
		return path.join(dir, 'bin', 'silicts.exe');
	}
	return { pin, reply, unpack };
}

async function environment(t) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'silicts-toolchain-'));
	t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
	const old = fixture(previous), next = fixture(current);
	const calls = [];
	const host = {
		platform: 'win32', arch: 'x64',
		async get(url, signal) {
			calls.push(url.href);
			assert.equal(signal.aborted, false);
			return url.href === asset ? ok(installer) : redirect(asset);
		},
		async exec(binary, args, options) {
			calls.push('install');
			assert.equal(options.windowsHide, true);
			assert.ok(!options.shell);
			assert.ok(!Object.keys(options.env).some(name => /^(NODE_|ELECTRON_|VSCODE_INSPECTOR_OPTIONS$)/i.test(name)));
			assert.equal(options.cwd, path.dirname(binary));
			assert.equal(path.dirname(options.cwd), root);
			assert.equal(path.basename(binary), 'silicts-init.exe');
			assert.deepEqual(await fs.readFile(binary), installer);
			assert.deepEqual(args.slice(0, 2), ['--yes', '--portable']);
			assert.equal(path.dirname(args[2]), root);
			await next.unpack(args[2]);
		},
		async probe(exe, args) {
			calls.push(args[0]);
			assert.equal(args[1], '--offline');
			const { pin, reply } = exe.includes(previous) ? old : next;
			return args[0] === '--version' ? reply : { ...reply, installation: { files: pin.files } };
		},
	};
	const make = overrides => createToolchain([old.pin, next.pin], { ...host, ...overrides });
	return { root, old, next, calls, make, host };
}

test('stable updates come from the extension pins and match the terminal installer', async () => {
	assert.equal(isNewer(current, previous), true);
	assert.equal(isNewer(previous, current), false);
	assert.equal(isNewer(current, current), false);
	assert.equal(isNewer(current, '0.9.2-dev'), false);
	assert.equal(isNewer(current, undefined), false);
	assert.equal(defaultRoot(os.tmpdir()), path.join(os.tmpdir(), 'Programs', 'SilicTS', 'releases'));
	assert.throws(() => defaultRoot('relative'), /LocalAppData/);
	const guide = await fs.readFile(fileURLToPath(new URL('../docs/portable-preview.md', import.meta.url)), 'utf8');
	assert.ok(guide.includes(latest.url));
	assert.ok(guide.includes(latest.sha256));
	assert.ok(Object.isFrozen(latest));
});

test('repair selects the exact frozen release after rollback and never substitutes latest', async t => {
	const { calls, old, make } = await environment(t);
	const engine = make();
	const pin = engine.releaseFor(previous);
	assert.equal(pin.version, previous);
	assert.equal(pin.inventorySha256, old.pin.inventorySha256);
	assert.ok(pin.url.endsWith('/v' + previous + '/silicts-init.exe'));
	assert.ok(Object.isFrozen(pin));
	assert.equal(engine.releaseFor(previous), pin);
	assert.equal(engine.releaseFor(current), engine.latest);
	assert.throws(() => engine.releaseFor('0.0.1'), /unavailable/);
	assert.deepEqual(calls, []);
});

test('a verified update keeps the prior working CLI available for offline rollback', async t => {
	const { root, calls, old, next, make } = await environment(t);
	const engine = make();
	const first = await old.unpack(path.join(root, previous));
	assert.equal(engine.latest.version, current);
	const result = await engine.install({ root });
	const exe = path.join(root, current, 'bin', 'silicts.exe');
	assert.deepEqual(result, { version: current, exe, reused: false });
	assert.deepEqual(calls.splice(0), [engine.latest.url, asset, 'install', '--version', 'doctor']);
	assert.deepEqual(await engine.listInstalled(root), [{ version: current, exe }, { version: previous, exe: first }]);
	assert.deepEqual(calls, []);
	assert.deepEqual(await engine.verifyInstalled(exe, current), next.reply);
	assert.deepEqual(await engine.install({ root, version: previous, offline: true }),
		{ version: previous, exe: first, reused: true });
	assert.deepEqual(calls, ['--version', 'doctor', '--version', 'doctor']);
	assert.deepEqual((await fs.readdir(root)).sort(), [current, previous]);
});

test('missing offline installs, unknown versions, unsupported hosts and cancellation cannot launch or fetch', async t => {
	const { root, calls, make } = await environment(t);
	const engine = make();
	await assert.rejects(engine.install({ root, offline: true }), /offline/);
	await assert.rejects(engine.install({ root, version: '../bad' }), /unavailable/);
	await assert.rejects(make({ platform: 'darwin' }).install({ root }), /Windows x64/);
	await assert.rejects(make({ arch: 'ia32' }).install({ root }), /Windows x64/);
	await assert.rejects(engine.install({ root, signal: AbortSignal.abort() }), { name: 'AbortError' });
	assert.deepEqual(calls, []);
	assert.deepEqual(await fs.readdir(root), []);
});

test('repair never launches an altered copy, preserves it, and reuses the fresh copy offline', async t => {
	const { root, calls, next, make } = await environment(t);
	const engine = make();
	const broken = await next.unpack(path.join(root, current));
	await fs.writeFile(broken, 'bad ' + current);
	await assert.rejects(engine.verifyInstalled(broken, current), /Changed SilicTS file/);
	await assert.rejects(engine.install({ root, offline: true }), /offline/);
	assert.deepEqual(calls, []);
	const result = await engine.install({ root });
	assert.equal(result.reused, false);
	assert.match(result.exe, /0\.10\.0-repair-/);
	assert.equal(await fs.readFile(broken, 'utf8'), 'bad ' + current);
	assert.deepEqual(calls.splice(0), [engine.latest.url, asset, 'install', '--version', 'doctor']);
	assert.deepEqual(await engine.install({ root, offline: true }), { ...result, reused: true });
	assert.deepEqual(calls, ['--version', 'doctor']);
});

test('tampered inventory, launcher path substitutions and unknown DLLs fail before a probe', async t => {
	const { root, calls, next, make } = await environment(t);
	const engine = make(), dir = path.join(root, current);
	const exe = await next.unpack(dir);
	await assert.rejects(engine.verifyInstalled(exe + '.cmd', current), /launcher/);
	await fs.writeFile(path.join(dir, 'bin', 'extra.dll'), 'fake');
	await assert.rejects(engine.verifyInstalled(exe, current), /Unexpected entry/);
	await fs.writeFile(path.join(dir, 'engine', 'preview.json'), JSON.stringify({ version: current, files: [], digest: hash('[]') }));
	await assert.rejects(engine.verifyInstalled(exe, current), /does not match/);
	assert.deepEqual(calls, []);
});

test('bad bytes, HTTP errors or unsafe redirects do not reach the installer', async t => {
	const { root, calls, make } = await environment(t);
	for (const [response, message] of [
		[ok('short'), /verification failed/],
		[ok(Buffer.alloc(installer.length)), /verification failed/],
		[ok(Buffer.alloc(installer.length + 1)), /Oversized/],
		[Object.assign(Readable.from([]), { statusCode: 404 }), /404/],
		[redirect('https://unrelated.example/'), /host/],
		[redirect('http://github.com/file'), /host/],
	]) {
		const engine = make({ get: async () => response });
		await assert.rejects(engine.install({ root }), message);
	}
	await assert.rejects(make({ get: async () => redirect(asset) }).install({ root }), /Too many/);
	assert.deepEqual(calls, []);
	assert.deepEqual(await fs.readdir(root), []);
});

test('a failed download or failed post-install doctor leaves previous installation usable', async t => {
	const { root, old, host, make } = await environment(t);
	const first = await old.unpack(path.join(root, previous));
	const interrupted = make({ exec: async () => { throw new Error('interrupted'); } });
	await assert.rejects(interrupted.install({ root }), /interrupted/);
	assert.deepEqual(await fs.readdir(root), [previous]);
	const failed = make({ probe: async (exe, args) => {
		const reply = await host.probe(exe, args);
		return args[0] === 'doctor' ? { ...reply, installation: { files: 0 } } : reply;
	} });
	await assert.rejects(failed.install({ root }), /doctor/);
	assert.deepEqual(await make().verifyInstalled(first, previous), old.reply);
	assert.deepEqual((await fs.readdir(root)).sort(), [current, previous]);
});

test('wrong engine identity stops activation before doctor', async t => {
	const { root, next, old, make } = await environment(t);
	let probes = 0;
	const engine = make({ probe: async () => { probes++; return old.reply; } });
	const exe = await next.unpack(path.join(root, current));
	await assert.rejects(engine.verifyInstalled(exe, current), /--version/);
	assert.equal(probes, 1);
});

test('a junction above a missing release root cannot redirect installation', async t => {
	const { root, calls, make } = await environment(t);
	const folder = path.join(root, 'local');
	await fs.mkdir(folder);
	const link = path.join(root, 'link');
	await fs.symlink(folder, link, process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(make().install({ root: path.join(link, 'new') }), /without links/);
	assert.deepEqual(await fs.readdir(folder), []);
	assert.deepEqual(calls, []);
});

test('inactive release removal checks the entire inventory without executing the selected version', async t => {
	const { root, next, calls, make } = await environment(t);
	const dir = path.join(root, current);
	const exe = await next.unpack(dir);
	const manifest = path.join(dir, 'engine', 'preview.json');
	next.pin.previewSha256 = hash(await fs.readFile(manifest));
	const tools = make();
	const inventory = await tools.removalInventory(dir, current);
	assert.ok(inventory.files.has(exe));
	assert.equal(inventory.files.size, 3);
	assert.equal(inventory.folders.at(-1), dir);
	const extra = path.join(dir, 'notes.txt');
	await fs.writeFile(extra, 'User content');
	await assert.rejects(tools.removalInventory(dir, current), /Unexpected entry/);
	assert.equal(await fs.readFile(extra, 'utf8'), 'User content');
	await fs.appendFile(manifest, '\n');
	await assert.rejects(tools.removalInventory(dir, current), /inventory file was modified/);
	assert.deepEqual(calls, []);
});
