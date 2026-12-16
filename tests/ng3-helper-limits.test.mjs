// SilicTS fixed firmware helper budgets. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { verifyHelperLimits } from '../tools/verify-firmware.mjs';

const limits = JSON.parse(readFileSync(new URL('./fixtures/ng3-helper-limits.json', import.meta.url)));
for (const image of limits.images) test('helper limits require a matching verified ' + image.name + ' input', () => {
	const build = { packageSha256: image.packageSha256, target: limits.target, aotAbiVersion: 10,
		buildOptions: { performance: { profile: 'speed' } }, integerLoops: { enabled: true },
		aotHelpers: { uvm_aot_set_number: { linked: true, irCallSites: image.calls.uvm_aot_set_number } } };
	const verify = patch => verifyHelperLimits({ ...build, ...patch }, limits);
	assert.equal(verify({}), image.name);
	assert.throws(() => verify({ aotAbiVersion: 9 }), /No matching/);
	assert.throws(() => verify({ packageSha256: 'new version' }), /No matching/);
	assert.throws(() => verify({ integerLoops: { enabled: false } }), /No matching/);
	assert.throws(() => verify({ buildOptions: { performance: { profile: 'baseline' } } }), /No matching/);
	for (const name of limits.absent)
		assert.throws(() => verify({ aotHelpers: { [name]: { linked: true, irCallSites: 0 } } }), /unexpectedly retained/);
	assert.throws(() => verify({ aotHelpers: { uvm_aot_set_number:
		{ linked: true, irCallSites: image.calls.uvm_aot_set_number + 1 } } }), /set_number exceeds/);
	assert.throws(() => verify({ aotHelpers: { uvm_aot_new: { linked: false, irCallSites: image.sites + 1 } } }), /IR call sites/);
	assert.throws(() => verify({ aotHelpers: Object.fromEntries(Array.from({ length: image.linked + 1 },
		(_, i) => ['uvm_aot_test_' + i, { linked: true, irCallSites: 1 }])) }), /linked helpers/);
});
