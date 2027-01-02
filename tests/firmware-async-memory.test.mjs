// SilicTS verified firmware async memory planning. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultFirmwareCore } from '../hardware/cores.mjs';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { asyncMemoryArgs, firmwareAsyncMemory, firmwareMemoryPlan, firmwareDisplayMemoryHeader, formatFirmwareAsyncMemory, validateFirmwareAsyncMemory } from '../tools/firmware-async-memory.mjs';

const memory = { psram: { sizeMiB: 2 } };
const internal = { regions: { dram: { usedBytes: 0 }, diram: { usedBytes: 82000 } } };
const config = { SPIRAM_USE_MALLOC: true, ESP_MAIN_TASK_STACK_SIZE: 65536, SPIRAM_MALLOC_RESERVE_INTERNAL: 65536 };
const target = resolve(process.env.CARGO_TARGET_DIR || 'target');
const emitter = ['debug', 'release'].map(p => join(target, p, 'uvm-aot' + (process.platform === 'win32' ? '.exe' : '')))
	.filter(existsSync).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
function describe(source, fixed = true) {
	assert.ok(emitter, 'build uvm-aot before running firmware memory checks');
	const { binary } = compileSourceArtifact(source, { fileName: 'async-plan.ts', target: 'ES3C28P' });
	const dir = mkdtempSync(join(tmpdir(), 'async-plan-'));
	try {
		const path = join(dir, 'test.uvm');
		writeFileSync(path, binary);
		const flags = fixed ? ['--emit-fixed-image', join(dir, 'test.fixed')] : [];
		return JSON.parse(execFileSync(emitter, [path, '--describe', ...asyncMemoryArgs, ...flags], { encoding: 'utf8', windowsHide: true }));
	} finally { rmSync(dir, { recursive: true, force: true }); }
}
const plan = (description, options = config) => firmwareAsyncMemory(description, memory, internal, options);

test('host planner uses target slots, counts aliasing views once and forgets dead roots', () => {
	const pkg = describe(`
		const bytes = new ArrayBuffer(2048);
		const a = new Uint8Array(bytes);
		const b = new Int16Array(bytes);
		const c = new Uint8Array(1024);
		const tmp = new Uint8Array(128);
		await Promise.resolve(1);
		console.log(bytes.byteLength, a[0], b[0], c[0]);
	`);
	const report = plan(pkg);
	assert.equal(report.slotBytes, 16);
	assert.equal(report.startupBufferFloorBytes, 3072);
	assert.equal(report.directSuspensions.knownBackingBytes, 3072);
	assert.ok(report.directSuspensions.liveSlotBytes < report.directSuspensions.denseBytes);
	assert.equal(report.heapPeakBytes, null);
	assert.match(formatFirmwareAsyncMemory(report), /3072 B proven/);
	const { ramPlan } = firmwareMemoryPlan(pkg, memory, internal, config);
	validateFirmwareAsyncMemory({ asyncMemory: report, ramPlan, memory }, pkg, internal, config);
	assert.throws(() => validateFirmwareAsyncMemory({ asyncMemory: report, memory }, pkg, internal, config), /RAM plan disagrees/);
	report.functions[0].liveSlotBytes++;
	assert.throws(() => validateFirmwareAsyncMemory({ asyncMemory: report, ramPlan, memory }, pkg, internal, config), /disagrees/);
	assert.throws(() => validateFirmwareAsyncMemory({ memory }, pkg, internal, config), /disagrees/);
});

test('direct child frames overlap only until their own result is awaited', () => {
	const child = `async function hold(a: Uint8Array) {
		const b = new Uint8Array(768);
		await Promise.resolve(0);
		console.log(a[0], b[0]);
	}
	const c = new Uint8Array(4096);`;
	for (const [count, calls] of [[1, 'await hold(c); await hold(c);'], [2, 'const p = hold(c); await hold(c); await p;']]) {
		const report = plan(describe(child + calls + 'console.log(c.length);'));
		const [main, task] = report.functions;
		assert.equal(report.directSuspensions.denseBytes, main.denseBytes + count * task.denseBytes);
		assert.equal(report.directSuspensions.knownBackingBytes, 4096 + count * 768);
		// Only the literal root allocation is inevitable on the straight startup prefix.
		assert.equal(report.startupBufferFloorBytes, 4096);
	}
});

test('only proven startup exhaustion rejects firmware, respecting PSRAM eligibility', () => {
	const pkg = describe(`const a = new Uint8Array(600000);
		await Promise.resolve(1); console.log(a[0]);`);
	assert.equal(plan(pkg).psramEligibleBytes, 2097152);
	assert.throws(() => plan(pkg, { ...config, SPIRAM_USE_MALLOC: false }), /requires at least 600000/);
	assert.throws(() => plan(pkg, { ...config, ESP_MAIN_TASK_STACK_SIZE: 512000 }), /owner stack/);
	const branch = plan(describe(`if (Date.now() > 0) {
		const a = new Uint8Array(600000); await Promise.resolve(1); console.log(a[0]);
	}`), { ...config, SPIRAM_USE_MALLOC: false });
	assert.equal(branch.startupBufferFloorBytes, 0);
	assert.equal(branch.directSuspensions, null);
	assert.match(formatFirmwareAsyncMemory(branch), /dynamic/);
});

test('sync programs need no async report and runtime input does not become a size fact', () => {
	assert.equal(plan(describe('console.log(42);')), undefined);
	const report = plan(describe(`async function read(n: int) {
		const bytes = new Uint8Array(n); await Promise.resolve(0); console.log(bytes[0]);
	}
	await read(int(Date.now() % 100));`));
	assert.equal(report.startupBufferFloorBytes, 0);
	assert.equal(report.functions.find(fn => fn.function === 1).knownBackingBytes, 0);
	assert.equal(report.heapPeakBytes, null);
});

test('internal-only images check a synchronous startup and its stack without creating an async report', () => {
	const local = { ESP_MAIN_TASK_STACK_SIZE: 65536, SPIRAM: false };
	const pkg = describe('const bytes = new Uint8Array(600000); console.log(bytes[0]);');
	assert.equal(plan(pkg), undefined);
	assert.throws(() => firmwareAsyncMemory(pkg, {}, internal, local), /requires at least 600000/);
	assert.throws(() => plan(pkg, { ...config, SPIRAM: false }), /requires at least 600000/);
	const guarded = describe('if (Date.now() > 0) { const bytes = new Uint8Array(600000); console.log(bytes[0]); }');
	assert.equal(firmwareAsyncMemory(guarded, {}, internal, local), undefined);
	assert.throws(() => plan(guarded, { ...local, ESP_MAIN_TASK_STACK_SIZE: 512000 }), /owner stack requires 512000/);
	const impossible = { regions: { dram: { usedBytes: 600000 }, diram: { usedBytes: 0 } } };
	assert.throws(() => firmwareAsyncMemory(guarded, {}, impossible, local), /Static allocations exceed/);
});

test('async planning charges actual RAM only and rejects a single buffer crossing a memory boundary', () => {
	const pkg = describe('const bytes = new Uint8Array(1024); await Promise.resolve(0); console.log(bytes[0]);');
	const report = firmwareAsyncMemory(pkg, {}, internal, { ...config, SPIRAM: false });
	assert.equal(report.psramEligibleBytes, 0);
	assert.equal(report.internalReserveBytes, 0);
	assert.equal(report.generalCeilingBytes, report.internalCeilingBytes - report.ownerStackBytes);
	const split = describe('const bytes = new Uint8Array(2200000); console.log(bytes[0]);');
	assert.throws(() => plan(split), /2200000-byte buffer, exceeding the 1048576-byte buffer limit/);
	// Simulate a core whose buffer limit exceeds its largest RAM region.
	split.asyncInputs.bufferLimit = 4 * 1048576;
	assert.throws(() => plan(split), /contiguous 2200000-byte/);
});

test('internal display budgeting accounts for DMA, a minimum stage and a separately timed LVGL draw', () => {
	const pkg = describe('const a = new Uint8Array(1024); console.log(a[0]);');
	pkg.application = { display: { width: 320, height: 240 } };
	const local = { ...config, SPIRAM: false, SPIRAM_USE_MALLOC: false };
	const { ramPlan, asyncMemory } = firmwareMemoryPlan(pkg, {}, internal, local);
	assert.equal(asyncMemory, undefined);
	assert.equal(ramPlan.startupBufferFloorBytes, 1024);
	assert.equal(firmwareMemoryPlan(pkg, {}, internal, { ...local, LIBC_NEWLIB_NANO_FORMAT: false }).ramPlan.ownerStackBytes, 65536 + 512);
	assert.equal(firmwareMemoryPlan(pkg, {}, internal, { ...local, LIBC_NEWLIB_NANO_FORMAT: true }).ramPlan.ownerStackBytes, 65536);
	assert.throws(() => firmwareMemoryPlan(pkg, {}, internal,
		{ ...local, ESP_MAIN_TASK_STACK_SIZE: 0, LIBC_NEWLIB_NANO_FORMAT: false }), /Invalid target memory/);
	assert.deepEqual(ramPlan.display, {
		dmaBytes: 20480, drawBytes: 20480, stageRegion: 'internal',
		stageRows: 64, stageBytes: 41024, minimumStageBytes: 20544,
	});
	assert.equal(ramPlan.generalCeilingBytes, ramPlan.internalCeilingBytes - ramPlan.ownerStackBytes - 20480 - 20544);
	assert.equal(firmwareDisplayMemoryHeader(pkg, {}), '#define UVM_DISPLAY_STAGE_ROWS 64\n#define UVM_STARTUP_BUFFER_BYTES 1024ULL\n');
	assert.equal(firmwareDisplayMemoryHeader(pkg, memory), '');
	const manifest = { memory: {}, ramPlan };
	validateFirmwareAsyncMemory(manifest, pkg, internal, local);
	ramPlan.display.stageBytes++;
	assert.throws(() => validateFirmwareAsyncMemory(manifest, pkg, internal, local), /RAM plan disagrees/);
	// A single strip may fit even though double staging would not.
	const leave = bytes => ({ ...local, ESP_MAIN_TASK_STACK_SIZE: ramPlan.internalCeilingBytes - bytes });
	const minimum = 20480 + 20544 + 20480;
	assert.doesNotThrow(() => firmwareMemoryPlan(pkg, {}, internal, leave(minimum)));
	assert.throws(() => firmwareMemoryPlan(pkg, {}, internal, leave(minimum - 1)), /LVGL needs/);
	assert.throws(() => firmwareMemoryPlan(pkg, {}, internal, leave(20480)), /display buffers require/);
	pkg.application.display.height = 10;
	assert.match(firmwareDisplayMemoryHeader(pkg, {}), /STAGE_ROWS 10\n/);
	assert.equal(firmwareMemoryPlan(pkg, {}, internal, local).ramPlan.display.drawBytes, 6400);
});

test('external staging remains separate from internal DMA, worker stacks and startup payloads', () => {
	const pkg = describe('const a = new Uint8Array(8192); console.log(a[0]);');
	pkg.application = { display: { width: 320, height: 240 } };
	pkg.audioDecoders = { codecs: ['mp3', 'aac'] };
	pkg.videoDecoder = { jpeg: true, h264: true, openh264: true };
	const { ramPlan } = firmwareMemoryPlan(pkg, memory, internal, config);
	assert.equal(ramPlan.audioStackBytes, 8192);
	assert.equal(ramPlan.videoStackBytes, 32768);
	assert.equal(ramPlan.display.stageRegion, 'external');
	assert.equal(ramPlan.display.stageBytes, 153664);
	assert.equal(ramPlan.generalCeilingBytes, ramPlan.internalCeilingBytes - 65536 - 8192 - 32768 - 20480 + 2097152 - 153664);
	assert.throws(() => firmwareMemoryPlan(pkg, memory, internal,
		{ ...config, ESP_MAIN_TASK_STACK_SIZE: ramPlan.internalCeilingBytes - 61439 }), /internal bytes/);
	pkg.application.display = { width: 1024, height: 1024 };
	assert.throws(() => firmwareMemoryPlan(pkg, memory, internal, config), /Display staging requires/);
	delete pkg.application.display;
	assert.equal(firmwareMemoryPlan(pkg, {}, internal, config).ramPlan.display, null);
	assert.equal(firmwareDisplayMemoryHeader(pkg, {}), '');
});

test('the core can expose separate heap and display banks without treating every bank as PSRAM', () => {
	const pkg = describe('const a = new Uint8Array(150000); console.log(a[0]);');
	pkg.application = { display: { width: 320, height: 240 } };
	const local = { ...config, SPIRAM: false, SPIRAM_USE_MALLOC: false };
	const banks = [
		{ id: 'sdram-a', bytes: 160000, heap: true, displayStaging: false },
		{ id: 'sdram-b', bytes: 100000, heap: true, displayStaging: false },
		{ id: 'panel', bytes: 160000, heap: false, displayStaging: true },
	];
	const core = { ...defaultFirmwareCore, resolveExternalRam: () => banks };
	const remaining = firmwareMemoryPlan(pkg, {}, internal, local, core).ramPlan.internalCeilingBytes;
	local.ESP_MAIN_TASK_STACK_SIZE = remaining - 32000;
	const { ramPlan } = firmwareMemoryPlan(pkg, {}, internal, local, core);
	assert.equal(ramPlan.externalBytes, 420000);
	assert.equal(ramPlan.display.stageRegion, 'external');
	assert.equal(ramPlan.generalCeilingBytes, 32000 - 20480 + 260000);
	assert.equal(ramPlan.largestRegionBytes, 160000);
	assert.equal(firmwareDisplayMemoryHeader(pkg, {}, core), '');
	// Plenty of aggregate memory cannot satisfy a single large request.
	banks[0].bytes = 120000;
	assert.throws(() => firmwareMemoryPlan(pkg, {}, internal, local, core), /contiguous 150000/);
	banks[0].id = 'sdram-b';
	assert.throws(() => firmwareMemoryPlan(pkg, {}, internal, local, core), /duplicate external RAM bank/);
});

test('all typed widths, trailing mask words and the non-fixed description agree', () => {
	const types = ['Int8', 'Uint8', 'Uint8Clamped', 'Int16', 'Uint16', 'Int32', 'Uint32', 'Float32', 'Float64'];
	const source = types.map((type, i) => `const a${i} = new ${type}Array(100);`).join('\n') +
		'\nawait Promise.resolve(1);\n' + types.map((_, i) => `console.log(a${i}.length);`).join('\n');
	const fixed = describe(source);
	const report = plan(fixed);
	assert.equal(report.startupBufferFloorBytes, 2700);
	assert.equal(report.functions[0].liveSlotBytes, types.length * report.slotBytes);
	assert.doesNotMatch(JSON.stringify(report), /"asyncInputs"|"code"/);
	assert.deepEqual(plan(describe(source, false)), report);
});

test('child with no await contributes no suspended frame, dynamic launch count has no static bound', () => {
	const report = plan(describe('async function fixed(){return 1;} const a = await fixed(); console.log(a);'));
	assert.equal(report.functions.length, 1);
	assert.equal(report.directSuspensions.denseBytes, report.functions[0].denseBytes);
	const loop = plan(describe('for(let i = 0; i < 3; i++) await Promise.resolve(i);'));
	assert.equal(loop.directSuspensions, null);
});
