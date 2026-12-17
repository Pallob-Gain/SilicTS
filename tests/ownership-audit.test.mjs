// D7 local evidence binds both generation and replay to the same inputs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { selectEmitter, validateAuditReceipt } from '../tools/ownership-audit.mjs';

test('D7 requires current tool, current sources and a matching local receipt', () => {
	const expected = { policy: 'checked-receiver-loans-v2', proof: 'a'.repeat(64), emitterSha256: 'b'.repeat(64), deviceSha256: 'd'.repeat(64) };
	assert.deepEqual(validateAuditReceipt(expected, { ...expected }, { ...expected }), expected);
	for (const mutated of [null, {}, { ...expected, policy: 'unchecked' },
		{ ...expected, trial: true }, { ...expected, deviceSha256: undefined },
		{ ...expected, proof: 'A'.repeat(64) }, { ...expected, emitterSha256: 'c'.repeat(64) }]) {
		assert.throws(() => validateAuditReceipt(expected, mutated, expected), /stale/);
		assert.throws(() => validateAuditReceipt(expected, expected, mutated), /stale/);
	}
});

test('D7 replay ignores caller opt-in and never follows a path in the manifest', async () => {
	const target = join(import.meta.dirname, 'fixtures', 'absent-D7-target');
	const manifest = { ownershipAudit: { emitter: 'arbitrary.exe' } };
	const previous = process.env.SILICTS_D7;
	try {
		process.env.SILICTS_D7 = '1';
		const normal = join(target, 'release', process.platform === 'win32' ? 'uvm-aot.exe' : 'uvm-aot');
		assert.deepEqual(await selectEmitter(target, true, {}), { emitter: normal });
		await assert.rejects(selectEmitter(target, true), /not enabled/);
		process.env.SILICTS_D7 = 'trial';
		await assert.rejects(selectEmitter(target, true), /not enabled/);
		assert.deepEqual(await selectEmitter(target, true, {}), { emitter: normal });
		delete process.env.SILICTS_D7;
		await assert.rejects(selectEmitter(target, false, manifest), /fixed-shape/);
		await assert.rejects(selectEmitter(target, true, manifest), /not enabled/);
		assert.deepEqual(await selectEmitter(target, true), { emitter: normal });
	} finally {
		if (previous === undefined) delete process.env.SILICTS_D7;
		else process.env.SILICTS_D7 = previous;
	}
});
