// SilicTS await placement trials. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { packageHash } from '../tools/aot-debug.mjs';
import { parseFirmware } from '../tools/firmware.mjs';
import { asyncTrialFragment, asyncTrialPlacement, asyncTrialRecord } from '../tools/firmware-async-iram.mjs';

async function benchmark(name) {
	const path = fileURLToPath(new URL('../examples/benchmark/' + name, import.meta.url));
	const sourceMap = { files: [{ path, sha256: packageHash(await readFile(path)) }] };
	return { fastOnly: true, description: { asyncCheckpoints: true }, features: {}, sourceMap };
}

test('await IRAM trials are private to the two uninstrumented async benchmarks', async () => {
	assert.equal(await asyncTrialPlacement({}, {}), undefined);
	assert.throws(() => parseFirmware(['a.uvm', '--async-hot-path', 'iram']), /Unknown firmware option/);
	for (const name of ['async.ts', 'async-controls.ts']) {
		const input = await benchmark(name);
		for (const placement of ['flash', 'iram'])
			assert.equal(await asyncTrialPlacement({ asyncHotPathTrial: placement }, input), placement);
	}
	const input = await benchmark('async.ts');
	const trial = { asyncHotPathTrial: 'iram' };
	for (const config of [{ testMode: true }, { profile: true }, { asyncHotPathTrial: 'auto' }])
		await assert.rejects(asyncTrialPlacement({ ...trial, ...config }, input), /trial/);
	for (const config of [{ fastOnly: false }, { description: {} }, { sourceMap: null },
		...['gui', 'network', 'audio', 'filesystem', 'threading'].map(key => ({ features: { [key]: true } }))])
		await assert.rejects(asyncTrialPlacement(trial, { ...input, ...config }), /trial/);
	input.sourceMap.files[0].sha256 = '0'.repeat(64);
	await assert.rejects(asyncTrialPlacement(trial, input), /source map/);
});

test('placement fragments differ only in output segment and include the literal suffix', () => {
	const flash = asyncTrialFragment('flash');
	assert.equal(flash.replaceAll('flash_text', 'iram0_text'), asyncTrialFragment('iram'));
	assert.match(flash, /\.uvm_async_hot\+/);
	assert.match(flash, /archive: libuvm_esp32s3\.a/);
	assert.match(flash, /SURROUND\(uvm_async_hot\)/);
	assert.doesNotMatch(flash, /KEEP/);
	assert.throws(() => asyncTrialFragment(''), /trial/);
});

// Representative Xtensa nm -S and objdump -rs records, before and after link.
const dump = `In archive /tmp/flash/libuvm_esp32s3.a:
await.o:     file format elf32-xtensa-le
RELOCATION RECORDS FOR [.uvm_async_hot.await.literal]:
OFFSET   TYPE              VALUE
00000000 R_XTENSA_32       external
Contents of section .uvm_async_hot.await.literal:
 0000 00000000 f0af8291                    ........
Contents of section .uvm_async_hot.await:
 0000 36410081 ffffe008 00a08230 91000090  6A.........0....
 0010 28301df0                             (0..
`;
function symbols(start, bytes = 28) {
	return [
		start.toString(16) + ' A _uvm_async_hot_start',
		(start + bytes).toString(16) + ' A _uvm_async_hot_end',
		(start + 8).toString(16) + ' 00000014 T uvm_aot_await',
	].join('\n');
}

test('fingerprint ignores build paths and linked addresses but binds instructions, literals and relocations', () => {
	const a = asyncTrialRecord('flash', symbols(0x42000020), dump);
	const b = asyncTrialRecord('iram', symbols(0x40378000), dump.replace('/tmp/flash', '/tmp/iram').replaceAll('\n', '\r\n'));
	assert.equal(a.bytes, 28);
	assert.match(a.fingerprint, /^sha256:[0-9a-f]{64}$/);
	assert.deepEqual({ ...a, placement: 'iram' }, b);
	for (const changed of ['36410081', 'f0af8291', 'external'])
		assert.notEqual(asyncTrialRecord('flash', symbols(0x42000020), dump.replace(changed, '00000001')).fingerprint, a.fingerprint);
	assert.throws(() => asyncTrialRecord('flash', symbols(0x42000020), dump.replace('.await.literal:', '.await.old:')), /object section/);
});

test('both trials reject a missing, mislocated or oversized linked group including padding', () => {
	for (const [placement, address, wrong] of [['iram', 0x40378000, 0x42000020], ['flash', 0x42000020, 0x40378000]]) {
		const measure = nm => asyncTrialRecord(placement, nm, dump);
		assert.equal(measure(symbols(address, 4096)).bytes, 4096);
		assert.throws(() => measure(symbols(address, 4100)), /4096/);
		for (const broken of [symbols(wrong), symbols(address, 24), symbols(address + 1),
			symbols(address).replace('uvm_aot_await', 'unknown'), symbols(address).repeat(2)])
			assert.throws(() => measure(broken), /await/);
	}
});
