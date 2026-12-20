// D7 local evidence binds both generation and replay to the same inputs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceDigest, selectEmitter, trialReceipt, validateAuditReceipt, verifyLoanCoverage } from '../tools/ownership-audit.mjs';

test('D7 requires both non-adjacent reads of one receiver and independent lifetime evidence', () => {
	const functions = ['mixed', 'repeat', 'conditional', 'grouped'].map((name, id) => ({
		name, id, borrowCandidates: [
			{ pc: 2, read: 4, owner: 5, arithmetic: true }, { pc: 2, read: 6, owner: 5, arithmetic: true },
			{ pc: 3, read: 6, owner: 5 }, { pc: 2, read: 6, owner: 7 }, { pc: 2, read: 3, owner: 5 },
		],
	}));
	const audit = functions.map(f => 'D7 borrow function=' + f.id + ' pc=2 read=4 owner=5 operand=1\n').join('');
	const second = 'D7 borrow function=3 pc=2 read=6 owner=5 operand=2\n';
	assert.equal(verifyLoanCoverage(audit + second, { functions }).length, 5);
	const noArithmetic = structuredClone(functions);
	noArithmetic[3].borrowCandidates[0].arithmetic = false;
	assert.throws(() => verifyLoanCoverage(audit + second, { functions: noArithmetic }), /arithmetic/);
	for (const bad of ['', second.replace('pc=2', 'pc=3'), second.replace('owner=5', 'owner=7'),
		second.replace('read=6', 'read=4'), second.replace('read=6', 'read=3')]) {
		assert.throws(() => verifyLoanCoverage(audit + bad, { functions }), /multiple distinct/);
	}
	assert.throws(() => verifyLoanCoverage(audit + second.replace('read=6', 'read=7'), { functions }), /liveness/);
});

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

test('D7 refuses old, incomplete or redirected parity evidence before reading a board session', async t => {
	const folder = mkdtempSync(join(tmpdir(), 'silicts-audit-'));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	mkdirSync(join(folder, 'release'));
	writeFileSync(join(folder, 'release', process.platform === 'win32' ? 'uvm-aot.exe' : 'uvm-aot'), 'emitter');
	writeFileSync(join(folder, 'probe.uvm'), 'package');
	const proof = 'a'.repeat(64), receipt = trialReceipt(proof, folder);
	writeFileSync(join(folder, 'checked.json'), JSON.stringify(receipt));
	const legacy = { proof, emitterSha256: receipt.emitterSha256, packageSha256: receipt.packageSha256,
		capture: 'recorded capture', restored: true };
	const evidence = { ...legacy, binarySha256: 'b'.repeat(64), captureSha256: 'c'.repeat(64),
		sessionSha256: 'd'.repeat(64), freeze: 'release', session: 'live' };
	const check = item => {
		writeFileSync(join(folder, 'parity.json'), JSON.stringify(item));
		return deviceDigest(folder, proof, folder);
	};
	for (const item of [legacy, { ...evidence, proof: '0'.repeat(64) }, { ...evidence, restored: false },
		{ ...evidence, binarySha256: undefined }, { ...evidence, binarySha256: 'b'.repeat(63) },
		{ ...evidence, captureSha256: null }, { ...evidence, sessionSha256: 'D'.repeat(64) }])
		await assert.rejects(check(item), /matching board evidence/);
	for (const item of [{ ...evidence, freeze: '../outside' }, { ...evidence, session: '../outside' }])
		await assert.rejects(check(item), /Invalid board image key/);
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
