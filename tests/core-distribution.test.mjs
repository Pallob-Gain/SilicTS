// SilicTS chip core discovery and distribution. MIT licensed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { firmwareCores } from '../hardware/cores.mjs';
import { coreBundleFiles, inspectCore, listCores } from '../tools/managed-core.mjs';
import { selectCore } from '../tools/managed-build.mjs';
import { toolchainId } from '../tools/toolchain-paths.mjs';

test('standalone core inventory includes the registry, descriptors, resolvers and platform locks', () => {
	const inventory = new Set(coreBundleFiles());
	assert.ok(inventory.has('hardware/cores.mjs'));
	for (const core of firmwareCores) {
		const base = 'cores/' + core.vendor + '/' + core.id;
		assert.ok(inventory.has(base + '/core.json'));
		assert.ok(inventory.has(base + '/peripherals.mjs'));
		if (core.resolveExternalRam) assert.ok(inventory.has(base + '/memory.mjs'));
		if (core.build.backend === 'teensy') assert.ok(inventory.has(core.platformSources + '/lowering.mjs'));
		assert.ok(inventory.has(core.build.backend === 'teensy' ? 'tools/setup-teensy.mjs' : core.platformSources + '/Cargo.lock'));
	}
	for (const path of inventory) assert.ok(existsSync(join(import.meta.dirname, '..', path)), path);
});

test('registered firmware has one managed inventory entry per chip and retains the shared S3 cache', async () => {
	const environment = { SILICTS_HOME: join(tmpdir(), 'SilicTS core ' + randomUUID()) };
	const listed = await listCores({ environment });
	assert.deepEqual(listed.map(({ id, name }) => ({ id, name })), firmwareCores.map(({ id, name }) => ({ id, name })));
	assert.equal(new Set(listed.map(item => item.id)).size, listed.length);
	const s3 = await inspectCore('esp32s3', { environment });
	assert.deepEqual(s3, listed.find(item => item.id === 'esp32s3'));
	assert.equal(s3.toolchainId, toolchainId);
	assert.equal(s3.directory, join(environment.SILICTS_HOME, 'data', 'packages', 's3-' + toolchainId.slice(0, 16)));
	assert.equal(existsSync(environment.SILICTS_HOME), false);
});

test('desktop targets and unregistered chips cannot select or probe a toolchain', async () => {
	const environment = { SILICTS_HOME: 'invalid-relative-cache' };
	for (const chip of ['desktop', 'unregistered-chip', '../esp32s3', 'constructor', '__proto__']) {
		assert.equal(await inspectCore(chip, { environment }), undefined);
		await assert.rejects(selectCore('ES3C28P', chip), { diagnosticCode: 'SIL1503' });
	}
});
