// SilicTS distribution tests. All install roots and trust data are disposable. MIT.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { manageRelease } from '../tools/managed-releases.mjs';
import tools from '../tools/vscode-extension/toolchain.cjs';
import feed from '../tools/vscode-extension/release-feed.cjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const v1 = '0.1.0', v2 = '0.1.1';
const identity = version => ({ version, digest: hash(version) });
async function newRoot(t) {
	const root = await mkdtemp(join(tmpdir(), 'SilicTS CLI update '));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

function subjects() {
	const metadata = Buffer.from(JSON.stringify({ schemaVersion: 1, host: 'win32-x64', version: v2,
		protocolVersion: 1, packageVersion: 40, aotAbiVersion: 10, bytes: 1024, unpackedBytes: 2048,
		entries: 25, inventorySha256: hash(v2), archive: 'SilicTS-0.1.1-win32-x64.zip', sha256: hash('zip'),
		gtk: { bytes: 800, files: [{ bytes: 900 }] } }));
	const entries = [['release.json', metadata], ['silicts-init.exe', 'setup'], ['SilicTS-0.1.1-win32-x64.zip', 'zip']];
	const signed = subject => ({ verificationResult: { statement: { subject } } });
	const all = entries.map(([name, data]) => ({ name, digest: { sha256: hash(data) } }));
	return { metadata, all, signed };
}

test('new releases need one matching installer, archive and inventory attestation', () => {
	const { metadata, all, signed } = subjects();
	const pin = feed.pinFromAttestation(metadata, [signed(all)], v2);
	assert.equal(pin.inventorySha256, hash(v2));
	assert.equal(pin.sha256, hash('setup'));
	assert.equal(pin.files, 25);
	assert.equal(pin.installedBytes, 2948);
	assert.throws(() => feed.pinFromAttestation(metadata, [signed(all)], v1));
	assert.throws(() => feed.pinFromAttestation(metadata, [signed([...all, all[0]])]), /single/);
	assert.throws(() => feed.pinFromAttestation(metadata, [signed(all.slice(0, 2)), signed(all.slice(2))]), /single/);
	assert.throws(() => feed.pinFromAttestation(Buffer.concat([metadata, Buffer.from(' ')]), [signed(all)]), /single/);
});

test('verified discovery survives offline restart and an invalid signature writes no receipt', async t => {
	const root = await newRoot(t), { metadata, all, signed } = subjects();
	const options = { platform: 'win32', arch: 'x64', get: async url => {
		assert.equal(url.hostname, 'github.com');
		const bytes = url.pathname.endsWith('/release.json') ? metadata : Buffer.from('test proof');
		return Object.assign(Readable.from([bytes]), { statusCode: 200 });
	} };
	const invalid = tools.createToolchain([], { ...options, verifyBuild: async () => { throw new Error('bad signature'); } });
	await assert.rejects(invalid.refresh({ root }), /bad signature/);
	assert.deepEqual(await readdir(root), []);
	const live = tools.createToolchain([], { ...options, verifyBuild: async dir => {
		assert.deepEqual(await readFile(join(dir, 'release.json')), metadata);
		return [signed(all)];
	} });
	assert.equal((await live.refresh({ root })).sha256, hash('setup'));
	const next = tools.createToolchain([], { ...options, get: () => assert.fail('offline network request') });
	assert.equal((await next.refresh({ root, offline: true })).version, v2);
	await assert.rejects(next.refresh({ root, version: '../bad' }));
	// A saved receipt cannot authorize an installer download by itself.
	await invalid.refresh({ root, offline: true });
	await assert.rejects(invalid.install({ root, version: v2 }), /bad signature/);
});

async function setup(t) {
	const root = await newRoot(t), events = [];
	const exe = v => join(root, v, 'bin', 'silicts.exe');
	const pinned = v => ({ version: v, inventorySha256: hash(v), downloadBytes: 123, installedBytes: 200 });
	const installed = new Set([v1]);
	const service = {
		isNewer: tools.isNewer,
		removalInventory: async dir => ({ files: new Map(), folders: [join(dir, 'bin'), dir] }),
		refresh: async ({ version }) => pinned(version ?? v2),
		releaseFor: pinned,
		install: async ({version, offline}) => {
			if (offline && !installed.has(version)) throw new Error('missing offline');
			events.push('install ' + version);
			installed.add(version);
			return { version, exe: exe(version) };
		},
		listInstalled: async () => [...installed].map(version => ({ version, exe: exe(version) })),
		verifyInstalled: async (_, version) => {
			if (!installed.has(version)) throw new Error('missing copy');
			return { engine: identity(version) };
		},
	};
	const run = (args, project) => manageRelease({ manager: exe(v1), args: args.split(' '), project }, identity(v1),
		{ root, tools: service, forward: async file => { events.push('run ' + file); return { forwarded: true, exe: file }; } });
	return { run, root, exe, events, service, installed };
}

test('updates are explicit, older projects retain their engine and rollback never rewrites a lock', async t => {
	const { run, root, exe, events } = await setup(t);
	assert.equal((await run('update --check')).dryRun, true);
	assert.equal((await run('self list')).active.version, v1);
	assert.deepEqual(events, []);
	assert.equal((await run('update --yes')).active.version, v2);
	assert.equal((await run('--version')).exe, exe(v2));
	const project = join(root, 'silicts.json'), file = join(root, 'silicts.lock.json');
	const before = JSON.stringify({ engine: { ...identity(v1), exe: 'untrusted.exe' } });
	await writeFile(file, before);
	assert.equal(await run('build', project), undefined);
	assert.equal((await run('self rollback')).active.version, v1);
	assert.equal(await run('sim'), undefined);
	assert.equal((await run('self use ' + v2)).active.version, v2);
	assert.equal(await readFile(file, 'utf8'), before);
	assert.ok(!events.includes('run untrusted.exe'));
});

test('a missing lock needs consent and the exact digest, even on restore', async t => {
	const { run, root, exe, events } = await setup(t);
	const project = join(root, 'silicts.json'), file = join(root, 'silicts.lock.json');
	await writeFile(file, JSON.stringify({ engine: identity(v2) }));
	await assert.rejects(run('build', project), /No verified/);
	await assert.rejects(run('restore --offline --yes', project), /No verified/);
	await writeFile(file, JSON.stringify({ engine: { version: v2, digest: hash('other') } }));
	await assert.rejects(run('restore --yes', project), /differs/);
	assert.deepEqual(events, []);
	await writeFile(file, JSON.stringify({ engine: identity(v2) }));
	assert.equal((await run('restore --yes', project)).exe, exe(v2));
	assert.equal((await run('self list')).active.version, v1);
});

test('failed update or repair keeps the previous selection and explicit installs do not activate', async t => {
	const { run, service, events } = await setup(t);
	await run('self install ' + v2 + ' --yes');
	assert.equal((await run('self list')).active.version, v1);
	assert.equal((await run('self repair')).version, v1);
	assert.deepEqual(events, ['install ' + v2]);
	service.install = async () => { throw new Error('interrupted'); };
	await assert.rejects(run('update --yes'), /interrupted/);
	await assert.rejects(run('self repair --yes'), /interrupted/);
	assert.equal((await run('self list')).active.version, v1);
	await assert.rejects(run('self use ../bad'));
	await assert.rejects(run('self rollback'), /previous/);
});

test('uninstall refuses active copies and preserves unrelated folders and projects', async t => {
	const { run, root } = await setup(t);
	assert.match((await run('uninstall')).message, /silicts-init.exe --uninstall/);
	await assert.rejects(run('uninstall ' + v1 + ' --yes'), /running manager/);
	await run('self install ' + v2 + ' --yes');
	await mkdir(join(root, v2, 'bin'), { recursive: true });
	await writeFile(join(root, 'project.txt'), 'intact');
	assert.ok((await run('uninstall ' + v2)).dryRun);
	assert.deepEqual(await readdir(join(root, v2)), ['bin']);
	await run('uninstall ' + v2 + ' --yes');
	assert.deepEqual(await readdir(root), ['project.txt']);
});

test('a late change during removal restores the version directory and preserves user data', async t => {
	const { run, service, root } = await setup(t);
	await run('self install ' + v2 + ' --yes');
	const dir = join(root, v2);
	await mkdir(join(dir, 'bin'), { recursive: true });
	service.removalInventory = async checked => {
		if (checked === dir) return;
		await writeFile(join(checked, 'late.txt'), 'untouched');
		throw new Error('Unexpected entry');
	};
	await assert.rejects(run('uninstall ' + v2 + ' --yes'), /Unexpected entry/);
	assert.equal(await readFile(join(dir, 'late.txt'), 'utf8'), 'untouched');
});
