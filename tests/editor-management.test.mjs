// SilicTS release selection and community package commands. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { management } from '../tools/vscode-extension/management.cjs';
import releaseTools from '../tools/vscode-extension/toolchain.cjs';
const { isNewer } = releaseTools;

async function fixture(t) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'SilicTS version test '));
	t.after(() => fs.rm(root, { force: true, recursive: true }));
	const a = { version: '0.1.0', exe: path.join(root, 'v1.exe') };
	const b = { version: '0.2.0', exe: path.join(root, 'v2.exe') };
	for (const copy of [a, b]) await fs.writeFile(copy.exe, '');
	const settings = { toolchainUpdates: 'notify' };
	const context = { globalState: new Map(), subscriptions: [] };
	const logs = [], actions = [], prompts = [];
	const workspace = { isTrusted: true, getConfiguration: () => ({ get: key => settings[key] }) };
	const window = {
		showInformationMessage: (msg, opts, action) => { prompts.push(msg); return actions.shift(); },
		showWarningMessage: msg => { prompts.push(msg); return actions.shift(); },
		showQuickPick: items => items[0],
		withProgress: (_options, fn) => fn({ report() {} }, { onCancellationRequested: () => ({ dispose() {} }) }),
	};
	const vscode = { window, workspace, env: {}, ProgressLocation: { Notification: 15 } };
	const tools = {
		latest: { ...b, sha256: 'a'.repeat(64), url: 'https://example.org/', downloadBytes: 100, installedBytes: 200 },
		releaseFor(version) { return { ...this.latest, version }; },
		isNewer, defaultRoot: () => root, listInstalled: async () => [b, a],
		install: async options => { logs.push(['install', options.version]); return b; },
		verifyInstalled: async (exe, version) => { logs.push(['verify', version]); return { engine: { digest: 'pinned' } }; },
	};
	const select = copy => { context.globalState.set('silictsRelease', copy); context.globalState.set('manager', copy?.exe); };
	const services = {
		supported: true, selected: () => context.globalState.get('manager'), offline: () => settings.offline,
		use: async (exe, info) => { logs.push(['use', info.version]); select({ ...info, exe }); return exe; },
		project: async () => ({ name: 'Demo', uri: { fsPath: root } }),
		activateBoard: (app, id) => logs.push(['board', id]), activateCore: (app, id) => logs.push(['core', id]),
	};
	const registry = {
		search: () => [{ kind: settings.kind, name: 'Demo', id: settings.id ?? 'demo', version: '1.0.0', description: 'Package' }],
		install: async (entry, options) => {
			assert.equal(options.project, root);
			logs.push(['add', entry.kind, options.offline]);
			return entry;
		},
		verify: async options => logs.push(['verify', options.project]),
		restore: async options => logs.push(['restore', options.project]),
	};
	const m = management(vscode, context, services, tools, registry);
	return { m, a, b, settings, logs, actions, prompts, workspace, tools, services, select, context, root };
}

test('a fresh profile requires explicit installation and cancellation runs nothing', async t => {
	const { m, a, actions, logs, settings, workspace, prompts, services, context } = await fixture(t);
	await m.startup();
	assert.equal(prompts.length, 0);
	await m.download();
	assert.equal(services.selected(), undefined);
	settings.offline = true;
	await assert.rejects(m.download(), /offline/);
	settings.offline = false;
	workspace.isTrusted = false;
	await m.download();
	assert.deepEqual(logs, []);
	workspace.isTrusted = true;
	actions.push('Install SilicTS');
	await m.download();
	assert.notEqual(services.selected(), a.exe);
	assert.deepEqual(logs, [['install', '0.2.0'], ['use', '0.2.0']]);
	assert.equal(context.subscriptions.length, 0);
});

test('a fresh profile finds managed releases offline and verifies a chosen copy without reinstalling', async t => {
	const { m, b, settings, logs, services, tools, workspace } = await fixture(t);
	settings.offline = true;
	tools.refresh = async options => {
		assert.deepEqual(options, { offline: true });
		return tools.latest;
	};
	const [copy] = await m.installedReleases();
	assert.deepEqual(copy, b);
	assert.deepEqual(logs, []);
	await m.useInstalled(copy, undefined);
	assert.deepEqual(logs, [['verify', b.version], ['use', b.version]]);
	assert.equal(services.selected(), b.exe);
	assert.deepEqual(m.activeRelease(), { ...b, hold: false });
	workspace.isTrusted = false;
	assert.deepEqual(await m.installedReleases(), []);
});

test('automatic upgrades are opt-in, side by side and respect project locks after a switch', async t => {
	const { m, actions, a, b, logs, settings, select, services, root, prompts } = await fixture(t);
	select(a);
	await m.startup();
	assert.match(prompts[0], /0\.2\.0/);
	settings.toolchainUpdates = 'off';
	await m.startup();
	settings.toolchainUpdates = 'automatic';
	settings.offline = true;
	await m.startup();
	assert.deepEqual(logs, []);
	settings.offline = false;
	await m.startup();
	assert.equal(services.selected(), b.exe);
	assert.equal(await m.forProject(root), b.exe);
	const lock = path.join(root, 'silicts.lock.json');
	await fs.writeFile(lock, JSON.stringify({ engine: { version: a.version, digest: 'pinned' } }));
	assert.equal(await m.forProject(root), a.exe);
	assert.equal(await m.forProject(root), a.exe);
	assert.deepEqual(logs, [['install', '0.2.0'], ['use', '0.2.0'], ['verify', '0.1.0']]);
	await fs.writeFile(lock, JSON.stringify({ engine: { version: a.version, digest: 'different', exe: b.exe } }));
	await assert.rejects(m.forProject(root), /matching installation/);
	assert.equal(actions.length, 0);
});

test('rollback checks files before switching and survives automatic updates on reload', async t => {
	const { m, a, b, settings, logs, services, select, tools } = await fixture(t);
	select(b);
	settings.toolchainUpdates = 'automatic';
	const verify = tools.verifyInstalled;
	tools.verifyInstalled = async () => { throw new Error('Damaged copy'); };
	await assert.rejects(m.switchVersion(), /Damaged/);
	assert.equal(services.selected(), b.exe);
	tools.verifyInstalled = verify;
	settings.offline = true;
	await m.switchVersion();
	settings.offline = false;
	await m.startup();
	assert.equal(services.selected(), a.exe);
	assert.deepEqual(logs, [['verify', '0.1.0'], ['use', '0.1.0']]);
});

test('failed updates, interrupted selections and local development installs preserve user choice', async t => {
	const { m, a, b, settings, services, select, tools, context } = await fixture(t);
	settings.toolchainUpdates = 'automatic';
	context.globalState.set('manager', a.exe);
	tools.install = async () => { throw new Error('Failed verification'); };
	await m.startup();
	select(a);
	await assert.rejects(m.startup(), /Failed verification/);
	assert.equal(services.selected(), a.exe);
	tools.install = async () => { select(undefined); return b; };
	await assert.rejects(m.startup(), /changed/);
	assert.equal(services.selected(), undefined);
});

test('missing copies offer recovery, while untrusted windows never prompt', async t => {
	const { m, b, actions, prompts, workspace, services, select } = await fixture(t);
	select({ ...b, exe: b.exe + '.missing' });
	workspace.isTrusted = false;
	await m.startup();
	assert.equal(prompts.length, 0);
	workspace.isTrusted = true;
	actions.push('Repair', 'Repair SilicTS');
	await m.startup();
	assert.equal(services.selected(), b.exe);
});

test('registry changes require consent and core and board selection use separate handlers', async t => {
	const { m, actions, settings, logs, root } = await fixture(t);
	settings.offline = true;
	await m.browse();
	await m.packages(true);
	assert.deepEqual(logs, []);
	for (const kind of ['library', 'board', 'core']) {
		settings.kind = kind;
		actions.push('Add to Project');
		await m.browse();
	}
	settings.id = 'esp32c6';
	actions.push('Add to Project');
	await m.browse();
	actions.push('Restore Packages');
	await m.packages(true);
	assert.deepEqual(logs, [
		['add', 'library', true], ['add', 'board', true], ['board', 'demo'], ['add', 'core', true],
		['core', 'demo'], ['add', 'core', true], ['core', 'esp32c6'], ['restore', root], ['verify', root],
	]);
});

test('repair restores the selected older copy without upgrading or removing the hold', async t => {
	const { m, a, settings, logs, actions, select, tools } = await fixture(t);
	select({ ...a, hold: true });
	settings.toolchainUpdates = 'automatic';
	actions.push('Repair SilicTS');
	tools.install = async options => {
		assert.equal(options.version, a.version);
		return { ...a, exe: a.exe + '.repaired' };
	};
	await m.download({ repair: true });
	await m.startup();
	assert.equal(m.activeRelease().hold, true);
	assert.deepEqual(logs, [['use', a.version]]);
});

test('background diagnostics and disabled updates cannot request an installer', async t => {
	const { m, a, b, select, tools, settings, actions, logs, prompts, root, services } = await fixture(t);
	select(a);
	const digest = 'a'.repeat(64);
	const lock = path.join(root, 'silicts.lock.json');
	const contents = JSON.stringify({ engine: { version: b.version, digest } });
	await fs.writeFile(lock, contents);
	tools.listInstalled = async () => [];
	tools.refresh = async ({ offline, version }) => {
		if (!offline) logs.push(['network', version]);
		return { ...tools.latest, inventorySha256: digest };
	};
	settings.toolchainUpdates = 'off';
	await m.startup();
	await assert.rejects(m.forProject(root, { prompt: false }), /requires SilicTS/);
	settings.offline = true;
	await assert.rejects(m.forProject(root), /requires SilicTS/);
	assert.deepEqual(prompts, []);
	assert.deepEqual(logs, []);
	settings.offline = false;
	actions.push('Install Locked Version');
	assert.equal(await m.forProject(root), b.exe);
	assert.deepEqual(logs, [['network', b.version], ['install', b.version]]);
	assert.equal(services.selected(), a.exe);
	assert.equal(await fs.readFile(lock, 'utf8'), contents);
});

test('a mismatched project lock cannot be used to install a different release', async t => {
	const { m, a, b, select, tools, actions, logs, root, prompts } = await fixture(t);
	select(a);
	const lock = path.join(root, 'silicts.lock.json');
	await fs.writeFile(lock, JSON.stringify({ engine: { version: b.version, digest: '0'.repeat(64) } }));
	tools.listInstalled = async () => [];
	tools.refresh = async () => ({ ...tools.latest, inventorySha256: '1'.repeat(64) });
	actions.push('Install Locked Version');
	await assert.rejects(m.forProject(root), /does not match/);
	await assert.rejects(m.forProject(root), /requires SilicTS/);
	assert.equal(prompts.length, 1);
	assert.deepEqual(logs, []);
});
