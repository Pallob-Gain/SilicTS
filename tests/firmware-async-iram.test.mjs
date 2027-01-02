// SilicTS placement of the ready await path. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { firmwareCore } from '../hardware/cores.mjs';
import { parseFirmware } from '../tools/firmware.mjs';
import { asyncHotDumpArgs, asyncHotFragment, asyncHotPlacement, asyncHotOverflow, asyncHotRecord, asyncHotRefusal, checkAsyncHotReserve, linkAsyncHot } from '../tools/firmware-async-iram.mjs';

const awaits = { fastOnly: true, llvm: '  %status_4 = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 0, i32 0)' };

test('the await group of a fixed build starts in IRAM unless a feature needs that memory', () => {
	assert.equal(parseFirmware(['a.uvm']).asyncHotPath, undefined);
	assert.equal(parseFirmware(['a.uvm', '--async-hot-path', 'iram']).asyncHotPath, 'iram');
	assert.throws(() => parseFirmware(['a.uvm', '--async-hot-path']), /Missing value/);
	assert.throws(() => parseFirmware(['a.uvm', '--async-hot-path', 'auto']), /flash or iram/);
	assert.throws(() => parseFirmware(['a.uvm', '--async-hot-path', 'iram', '--mode', 'vm']), /requires --mode aot/);
	assert.equal(asyncHotPlacement({}, awaits), 'iram');
	assert.equal(asyncHotPlacement({}, { ...awaits, features: { gui: true } }), 'iram');
	for (const feature of ['network', 'threading']) {
		const inputs = { ...awaits, features: { [feature]: true } };
		assert.equal(asyncHotPlacement({}, inputs), 'flash');
		assert.equal(asyncHotPlacement({ asyncHotPath: 'iram' }, inputs), 'iram');
	}
	for (const asyncHotPath of ['flash', 'iram']) assert.equal(asyncHotPlacement({ asyncHotPath }, awaits), asyncHotPath);
	for (const asyncHotPath of ['auto', '', null]) assert.throws(() => asyncHotPlacement({ asyncHotPath }, awaits), /flash or iram/);
	// A declaration alone is not a call. Promise reactions need no await.
	for (const change of [{ fastOnly: false }, { fastOnly: undefined }, { llvm: '' },
		{ llvm: 'declare i32 @uvm_aot_await(ptr, i32, i32, i32)\n %x = call i32 @uvm_aot_promise_op(ptr %ctx)' }]) {
		assert.equal(asyncHotPlacement({}, { ...awaits, ...change }), undefined);
		assert.throws(() => asyncHotPlacement({ asyncHotPath: 'iram' }, { ...awaits, ...change }), /awaits/);
	}
});

test('special await placement requires the matching core layout and object format', () => {
	const s3 = firmwareCore('esp32s3'), c3 = firmwareCore('esp32c3');
	assert.equal(asyncHotPlacement({}, { ...awaits, core: s3 }), 'iram');
	assert.equal(asyncHotPlacement({}, { ...awaits, core: s3, features: { network: true } }), 'flash');
	assert.equal(asyncHotFragment('flash', s3), asyncHotFragment('flash'));

	// A RISC-V Wi-Fi application has no Xtensa literal pool. Classic Xtensa
	// and S2 support literal pools, but have different flash and IRAM ranges.
	for (const core of [c3, firmwareCore('esp32'), firmwareCore('esp32s2'),
		{ ...c3, build: { ...c3.build, asyncHotLayout: s3.build.asyncHotLayout } }]) {
		assert.equal(asyncHotPlacement({}, { ...awaits, core }), undefined);
		const input = { ...awaits, core, features: { network: true } };
		assert.equal(asyncHotPlacement({}, input), undefined);
		for (const asyncHotPath of ['flash', 'iram']) {
			assert.throws(() => asyncHotPlacement({ asyncHotPath }, input), /--async-hot-path is not supported/);
			assert.throws(() => asyncHotFragment(asyncHotPath, core), /--async-hot-path is not supported/);
		}
	}
});

test('IRAM needs the internal pool, the owner stack and driver room after static data', () => {
	const config = { SPIRAM_MALLOC_RESERVE_INTERNAL: 65536, ESP_MAIN_TASK_STACK_SIZE: 65536 };
	const ram = free => ({ capacityBytes: 341760, usedBytes: 341760 - free });
	checkAsyncHotReserve('iram', config, ram(163840));
	assert.throws(() => checkAsyncHotReserve('iram', config, ram(163839)), /163840 bytes.*found 163839/);
	// Networking and threads keep a larger pool. A board without PSRAM has none.
	assert.throws(() => checkAsyncHotReserve('iram', { ...config, SPIRAM_MALLOC_RESERVE_INTERNAL: 131072 }, ram(190901)), /Use flash/);
	checkAsyncHotReserve('iram', { ESP_MAIN_TASK_STACK_SIZE: 65536 }, ram(98304));
	for (const [bad, free] of [[{}, ram(163840)], [config, undefined], [config, {}]])
		assert.throws(() => checkAsyncHotReserve('iram', bad, free), /resolved internal RAM/);
	checkAsyncHotReserve('flash', {}, undefined);
	checkAsyncHotReserve(undefined, {}, undefined);
});

test('every linked member is a section of the runtime and is measured', async () => {
	const sources = await Promise.all(['aot.rs', 'async_execution.rs'].map(name =>
		readFile(new URL('../runtime/src/' + name, import.meta.url), 'utf8')));
	const linked = sources.flatMap(source => [...source.matchAll(/feature = "async-hot-path"\), link_section = "(\.uvm_async_hot\.\w+)"/g)].map(match => match[1]));
	assert.ok(linked.length > 1);
	assert.deepEqual([...linked, ...linked.map(name => name + '.literal')].sort(),
		asyncHotDumpArgs.filter(name => name.startsWith('.uvm_async_hot.')).sort());
});

test('placement fragments differ only in output segment and include the literal suffix', () => {
	const flash = asyncHotFragment('flash');
	assert.equal(flash.replaceAll('flash_text', 'iram0_text'), asyncHotFragment('iram'));
	assert.match(flash, /\.uvm_async_hot\+/);
	assert.match(flash, /archive: libuvm_esp32s3\.a/);
	assert.match(flash, /SURROUND\(uvm_async_hot\)/);
	assert.doesNotMatch(flash, /KEEP/);
	assert.throws(() => asyncHotFragment(''), /flash or iram/);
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
	const a = asyncHotRecord('flash', symbols(0x42000020), dump);
	const b = asyncHotRecord('iram', symbols(0x40378000), dump.replace('/tmp/flash', '/tmp/iram').replaceAll('\n', '\r\n'));
	assert.equal(a.bytes, 28);
	assert.match(a.fingerprint, /^sha256:[0-9a-f]{64}$/);
	assert.deepEqual({ ...a, placement: 'iram' }, b);
	for (const changed of ['36410081', 'f0af8291', 'external'])
		assert.notEqual(asyncHotRecord('flash', symbols(0x42000020), dump.replace(changed, '00000001')).fingerprint, a.fingerprint);
	// Another member is optional but never ambiguous.
	const member = 'Contents of section .uvm_async_hot.general:\n 0000 36410081                    6A..\n';
	assert.notEqual(asyncHotRecord('flash', symbols(0x42000020), dump + member).fingerprint, a.fingerprint);
	assert.throws(() => asyncHotRecord('flash', symbols(0x42000020), dump + member + member), /object section/);
	assert.throws(() => asyncHotRecord('flash', symbols(0x42000020), dump.replace('.await.literal:', '.await.old:')), /object section/);
});

test('both placements reject a missing or mislocated group and IRAM has a size limit', () => {
	for (const [placement, address, wrong] of [['iram', 0x40378000, 0x42000020], ['flash', 0x42000020, 0x40378000]]) {
		const measure = nm => asyncHotRecord(placement, nm, dump);
		assert.equal(measure(symbols(address, 4096)).bytes, 4096);
		if (placement === 'iram') assert.throws(() => measure(symbols(address, 4100)), /4096/);
		else assert.equal(measure(symbols(address, 4100)).bytes, 4100);
		for (const broken of [symbols(wrong), symbols(address, 24), symbols(address + 1),
			symbols(address).replace('uvm_aot_await', 'unknown'), symbols(address).repeat(2)])
			assert.throws(() => measure(broken), /await/);
	}
});

test('only a linker report about internal RAM counts as a missing place for the group', () => {
	for (const message of ["ld.exe: region `iram0_0_seg' overflowed by 1024 bytes", "ld: region `dram0_0_seg' overflowed by 8 bytes",
		'ld.exe: IRAM0 segment data does not fit.', 'ld: DRAM segment data does not fit.'])
		assert.match(asyncHotOverflow('[1/2] Linking\r\n' + message + '\r\ncollect2: error'), /internal RAM/, message);
	for (const message of ["region `iram0_2_seg' overflowed by 1024 bytes", "region `drom0_0_seg' overflowed", 'undefined reference to `x\'',
		'RTC_SLOW segment data does not fit.', 'ASSERT iram0_0_seg', ''])
		assert.equal(asyncHotOverflow(message), undefined, message);
});

test('a builder choice of IRAM links again with flash and every other error stays', async t => {
	t.mock.method(console, 'log', () => {});
	const overflow = 'IRAM0 segment data does not fit.';
	const build = async (placement, { chosen = false, failures = [], message = overflow, refusal } = {}) => {
		const steps = [];
		const result = await linkAsyncHot(placement, {
			chosen, messages: () => (steps.push('messages'), message), refusal: () => (steps.push('refusal'), refusal),
			moveToFlash: async () => { await undefined; steps.push('flash'); },
			link: () => { steps.push('link'); if (failures.shift()) throw new Error('link failed'); },
		}).catch(error => error.message);
		return [result, ...steps];
	};
	for (const placement of ['flash', undefined]) assert.deepEqual(await build(placement), [placement, 'link']);
	assert.deepEqual(await build('iram'), ['iram', 'link', 'refusal']);
	assert.deepEqual(await build('iram', { refusal: 'full' }), ['flash', 'link', 'refusal', 'flash', 'link']);
	assert.deepEqual(await build('iram', { failures: [true] }), ['flash', 'link', 'messages', 'flash', 'link']);
	assert.deepEqual(await build('iram', { failures: [true], message: 'undefined reference' }), ['link failed', 'link', 'messages']);
	assert.deepEqual(await build('iram', { failures: [true, true] }), ['link failed', 'link', 'messages', 'flash', 'link']);
	// The user asked for this placement, so the build fails.
	assert.deepEqual(await build('iram', { chosen: true }), ['iram', 'link']);
	for (const placement of ['iram', 'flash', undefined])
		assert.deepEqual(await build(placement, { chosen: true, failures: [true] }), ['link failed', 'link']);
});

test('an automatic choice gives the reason for flash and never hides a broken link', () => {
	const config = { SPIRAM_MALLOC_RESERVE_INTERNAL: 65536, ESP_MAIN_TASK_STACK_SIZE: 65536 };
	const ram = free => ({ capacityBytes: 341760, usedBytes: 341760 - free });
	assert.equal(asyncHotRefusal(symbols(0x40378000, 4096), config, ram(163840)), undefined);
	assert.match(asyncHotRefusal(symbols(0x40378000, 4100), config, ram(163840)), /4100 bytes and the limit is 4096/);
	assert.match(asyncHotRefusal(symbols(0x40378000), config, ram(163839)), /163840 bytes.*163839/);
	assert.throws(() => asyncHotRefusal(symbols(0x42000020), config, ram(163840)), /misplaced/);
	assert.throws(() => asyncHotRefusal('', config, ram(163840)), /Missing/);
	assert.throws(() => asyncHotRefusal(symbols(0x40378000), {}, ram(163840)), /resolved internal RAM/);
});
