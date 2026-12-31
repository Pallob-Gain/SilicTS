// SilicTS library scope and Arduino source restoration. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { arduinoSources, prepareArduinoSources } from '../tools/arduino-sources.mjs';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'SilicTS Arduino '));
	const prior = process.env.SILICTS_HOME;
	process.env.SILICTS_HOME = path.join(root, 'home');
	t.after(() => {
		if (prior === undefined) delete process.env.SILICTS_HOME;
		else process.env.SILICTS_HOME = prior;
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
	});
	const cache = path.join(process.env.SILICTS_HOME, 'cache/downloads/libraries');
	const archive = execFileSync(process.env.UVM_PYTHON || 'python', ['-I', '-c', [
		'import io, sys, zipfile',
		'b = io.BytesIO()',
		'with zipfile.ZipFile(b, "w") as z:',
		'    z.writestr("fixture/library.properties", "name=fixture")',
		'    z.writestr("fixture/src/test.h", "#define READY 1")',
		'sys.stdout.buffer.write(b.getvalue())',
	].join('\n')], { windowsHide: true });
	const sha256 = createHash('sha256').update(archive).digest('hex');
	const make = (name, version, dependencies) => ({
		name, version, dependencies, url: 'https://downloads.arduino.cc/libraries/' + name + '-' + version + '.zip',
		size: archive.length, checksum: 'SHA-256:' + sha256,
	});
	const libraries = [make('Display', '2.0.0', [{ name: 'Bus', version: '>=1.0.0' }]),
		make('Bus', '1.0.0'), make('Bus', '1.1.0')];
	const index = () => gzipSync(JSON.stringify({ libraries }));
	const requests = [];
	t.mock.method(globalThis, 'fetch', async address => {
		const name = address.pathname.split('/').at(-1);
		requests.push(name);
		return new Response(name === 'library_index.json.gz' ? index() : archive);
	});
	return { root, cache, libraries, requests, sha256, index };
}

test('managed Arduino downloads are shared, but each install extracts verified source into its own root', async t => {
	const { root, cache, requests } = fixture(t);
	const a = path.join(root, 'first'), b = path.join(root, 'second');
	const result = await prepareArduinoSources(a, 'Display', undefined, { version: '2.0.0' });
	assert.equal(result.dependencies[0].version, '1.1.0');
	assert.equal(result.primary.source, 'arduino/display/2.0.0/source/fixture');
	assert.deepEqual(requests, ['library_index.json.gz', 'Bus-1.1.0.zip', 'Display-2.0.0.zip']);
	const header = path.join(result.primary.source, 'src/test.h');
	fs.writeFileSync(path.join(a, header), 'local changes');
	const restored = await prepareArduinoSources(b, 'Display', '2.0.0', null, { offline: true, locked: result });
	assert.deepEqual(restored, result);
	assert.equal(fs.readFileSync(path.join(b, header), 'utf8'), '#define READY 1');
	assert.ok(!fs.existsSync(path.join(cache, header)));
	assert.ok(!fs.existsSync(path.join(a, 'arduino/display/2.0.0/source.zip')));
	fs.writeFileSync(path.join(cache, 'arduino/display/2.0.0/source.zip'), 'bad cached download');
	await assert.rejects(prepareArduinoSources(path.join(root, 'third'), 'Display', null, null, { offline: true }),
		/invalid Arduino download in offline mode/);
	assert.equal(requests.length, 3);
});

test('restore pins exact direct and transitive versions and checksums before extraction', async t => {
	const { root, requests, sha256 } = fixture(t);
	const locked = { primary: { name: 'Display', version: '2.0.0', sha256 },
		dependencies: [{ name: 'Bus', version: '1.0.0', sha256 }] };
	const result = await prepareArduinoSources(path.join(root, 'a'), 'Display', undefined, null, { locked });
	assert.equal(result.dependencies[0].version, '1.0.0');
	assert.ok(requests.includes('Bus-1.0.0.zip'));
	const fresh = path.join(root, 'unused');
	const restore = () => prepareArduinoSources(fresh, 'Display', undefined, null, { locked, offline: true });
	for (const pin of [locked.primary, ...locked.dependencies]) {
		pin.sha256 = '0'.repeat(64);
		await assert.rejects(restore(), /differs from the lock/);
		pin.sha256 = sha256;
	}
	locked.dependencies = [];
	await assert.rejects(restore(), /incompatible Arduino pin/);
	assert.ok(!fs.existsSync(fresh));
});

test('offline mode never fetches and invalid registry paths cannot choose an extraction directory', async t => {
	const { root, requests, libraries, cache, index } = fixture(t);
	const folder = path.join(root, 'app');
	const install = () => prepareArduinoSources(folder, 'Display', null, null, { offline: true });
	await assert.rejects(install(), /offline mode/);
	libraries[0].version = '../../bad';
	fs.writeFileSync(path.join(cache, 'library_index.json.gz'), index());
	await assert.rejects(install(), /Invalid Arduino archive metadata/);
	assert.deepEqual(requests, []);
	assert.ok(!fs.existsSync(folder));
});

test('checkout-only Arduino extraction still uses its existing project cache', async t => {
	const { root, requests, cache } = fixture(t);
	const app = path.join(root, 'checkout');
	const result = await arduinoSources(app, 'Display', '2.0.0');
	assert.equal(result.primary.source, '.cache/libraries/arduino/display/2.0.0/source/fixture');
	assert.ok(!fs.existsSync(cache));
	assert.deepEqual(await arduinoSources(app, 'Display', '2.0.0'), result);
	assert.equal(requests.length, 3);
});

test('online managed installs refresh the shared index once on a version miss', async t => {
	const { root, libraries, requests } = fixture(t);
	await prepareArduinoSources(path.join(root, 'a'), 'Bus', '1.0.0');
	libraries.push({ ...libraries[1], version: '2.0.0', url: 'https://downloads.arduino.cc/libraries/Bus-2.0.0.zip' });
	const result = await prepareArduinoSources(path.join(root, 'b'), 'Bus', '2.0.0');
	assert.equal(result.primary.version, '2.0.0');
	assert.deepEqual(requests, ['library_index.json.gz', 'Bus-1.0.0.zip', 'library_index.json.gz', 'Bus-2.0.0.zip']);
});
