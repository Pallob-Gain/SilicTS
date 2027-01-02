// SilicTS audio operation selection and native worker specialization. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateHardwareConfig } from '../hardware/catalog.mjs';
import { driverSnapshot, resolveDriver } from '../hardware/drivers.mjs';
import { NATIVE_BINDINGS } from '../sdk/audio/bindings.mjs';
import { findClang } from '../tools/aot.mjs';
import { firmwareAudioSelection, firmwareAudioHeader, validateFirmwareAudioSelection,
	firmwareAudioDriverDefines, validateFirmwareAudioDriverDefines } from '../tools/firmware-audio.mjs';

const { audio } = validateHardwareConfig({ target: 'ES3C28P', hardwareRequirements: ['audio'] });
const driver = resolveDriver('audio', audio.driver);
const selected = { driver, native: driver.platforms.esp32s3 };
const snapshots = [driverSnapshot(driver)];
const description = (...ops) => ({ application: { audio },
	nativeImports: ops.map(op => ({ name: 'silicts.audio.' + op, version: op === 'encoded.info' ? 2 : 1 })) });
const choose = (...ops) => firmwareAudioSelection(description(...ops));

test('the audio selection is canonical and checked against the verified package', () => {
	assert.equal(firmwareAudioSelection({ nativeImports: [{ name: 'silicts.tcp.listen' }] }), null);
	const input = description('write', 'open', 'write', 'isSimulated');
	const selection = firmwareAudioSelection(input);
	assert.deepEqual(selection, { version: 1, operations: ['open', 'write'] });
	const header = firmwareAudioHeader(audio, selected, selection);
	assert.deepEqual(validateFirmwareAudioSelection(selection, input, {}, header, snapshots), selection);
	assert.throws(() => validateFirmwareAudioSelection(selection, input, {}, header.replace('data_in = 6', 'data_in = -1'), snapshots), /configuration/);
	assert.throws(() => validateFirmwareAudioSelection(selection, input, {}, header.replace('AUDIO_WRITE', 'AUDIO_READ'), snapshots), /configuration/);
	for (const bad of [null, choose('write'), choose('open', 'write', 'gain'), { ...selection, version: 2 }])
		assert.throws(() => validateFirmwareAudioSelection(bad, input), /disagrees/);
	assert.equal(choose('newDirection'), null);
	assert.equal(firmwareAudioSelection({ nativeImports: [{ name: 'silicts.audio.read', version: 2 }] }), null);
	assert.throws(() => firmwareAudioHeader(audio, selected, { version: 1, operations: ['unsupported'] }), /Invalid native audio/);
	const full = firmwareAudioSelection({ nativeImports: NATIVE_BINDINGS.map(({ id, version }) => ({ name: id, version })) });
	assert.equal(full.operations.length, NATIVE_BINDINGS.length - 1);
});

test('output-only opens let the driver omit capture while preserving board wiring and clock requirements', () => {
	const capture = 'UVM_AUDIO_OMIT_CAPTURE=1', gain = 'UVM_AUDIO_OMIT_GAIN=1';
	for (const op of ['open', 'stream.open', 'aac.open', 'mp3.open']) {
		const selection = choose(op, 'volume', 'close');
		const output = firmwareAudioHeader(audio, selected, selection);
		assert.match(output, /data_in = 6,/);
		assert.match(output, /data_out = 8,/);
		assert.match(output, /mclk = 4,/);
		assert.deepEqual(firmwareAudioDriverDefines(audio, selection), [capture, gain]);
		validateFirmwareAudioDriverDefines(audio, selection, '"' + capture + '" "' + gain + '"');
		assert.throws(() => validateFirmwareAudioDriverDefines(audio, selection, '"' + gain + '"'), /Audio driver/);
	}
	assert.deepEqual(firmwareAudioDriverDefines(audio, choose('open', 'gain')), [capture]);
	assert.deepEqual(firmwareAudioDriverDefines(audio, choose('stream.open', 'read')), [gain]);
	const duplex = choose('open', 'gain', 'read');
	assert.deepEqual(firmwareAudioDriverDefines(audio, duplex), []);
	assert.throws(() => validateFirmwareAudioDriverDefines(audio, duplex, '"' + capture + '"'), /Audio driver/);
	const receiver = { ...audio, i2s: { ...audio.i2s, dataOut: null } };
	assert.deepEqual(firmwareAudioDriverDefines(receiver, choose('open')), [gain]);
	assert.deepEqual(firmwareAudioDriverDefines(audio, null), []);
});

test('explicit native dependencies keep only their own bridge open', () => {
	const input = description('stream.open', 'write', 'close');
	const options = { nativeLibraries: ['panel'], nativeLibraryNeeds: [{ id: 'panel', declared: true, needs: ['silicts-fs'] }] };
	const selection = firmwareAudioSelection(input, options);
	assert.deepEqual(selection, firmwareAudioSelection(input));
	const header = firmwareAudioHeader(audio, selected, selection, options);
	validateFirmwareAudioSelection(selection, input, options, header, snapshots);
	options.nativeLibraryNeeds[0].needs = ['silicts-audio'];
	assert.equal(firmwareAudioSelection(input, options), null);
	assert.equal(firmwareAudioHeader(audio, selected, selection, options), firmwareAudioHeader(audio, selected));
});

test('opaque callers retain the full worker and original board pins', () => {
	const input = description('open', 'write', 'close');
	const original = firmwareAudioHeader(audio, selected);
	for (const options of [{ nativeLibraries: ['app.code'] }, { arduino: true }, { mode: 'vm' }]) {
		assert.equal(firmwareAudioSelection(input, options), null);
		assert.equal(firmwareAudioHeader(audio, selected, null, options), original);
		assert.equal(firmwareAudioHeader(audio, selected, firmwareAudioSelection(input), options), original);
		assert.equal(validateFirmwareAudioSelection(null, input, options, original, snapshots), null);
		assert.throws(() => validateFirmwareAudioSelection(firmwareAudioSelection(input), input, options, original, snapshots), /disagrees/);
	}
});

test('compiled worker accepts only linked operations and drops unused PCM and decoder paths', t => {
	let clang;
	try { clang = findClang(); }
	catch (error) { if (process.env.UVM_REQUIRE_LLVM === '1') throw error; return t.skip(error.message); }
	const dir = mkdtempSync(join(tmpdir(), 'silicts-audio-selection-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const write = (name, text) => writeFileSync(join(dir, name), text);
	mkdirSync(join(dir, 'freertos'));
	write('esp_err.h', `#pragma once
typedef int esp_err_t;
enum { ESP_OK, ESP_FAIL, ESP_ERR_NO_MEM, ESP_ERR_TIMEOUT, ESP_ERR_INVALID_ARG, ESP_ERR_NOT_SUPPORTED };
const char *esp_err_to_name(int);
`);
	write('freertos/FreeRTOS.h', `#include <stdint.h>
typedef int portMUX_TYPE;
typedef void *TaskHandle_t;
#define portMUX_INITIALIZER_UNLOCKED 0
#define portENTER_CRITICAL(p) ((void)(p))
#define portEXIT_CRITICAL(p) ((void)(p))
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xffffffffu
#define pdMS_TO_TICKS(n) (n)
`);
	write('freertos/task.h', `int xTaskCreate(void (*)(void*),const char *,unsigned,void*,unsigned,TaskHandle_t*);
void xTaskNotifyGive(TaskHandle_t);
void vTaskDelay(unsigned);
void taskYIELD(void);
void ulTaskNotifyTake(int,unsigned);
`);
	write('esp_timer.h', '#include <stdint.h>\nint64_t esp_timer_get_time(void);\n');
	write('probe.c', `#include "uvm_audio.c"
int accepts_read(void) { audio_operation op; uint32_t n; return parse_operation(AUDIO_READ, &op, &n); }
int accepts_gain(void) { audio_operation op; uint32_t n; return parse_operation(AUDIO_GAIN, &op, &n); }
int accepts_write(void) { audio_operation op; uint32_t n; return parse_operation(AUDIO_WRITE, &op, &n); }
`);
	const compile = (...ops) => {
		write('uvm_audio_config.h', firmwareAudioHeader(audio, selected, choose(...ops)));
		const flags = firmwareAudioDriverDefines(audio, choose(...ops)).map(flag => '-D' + flag);
		if (ops.includes('stream.open')) flags.push('-DUVM_AUDIO_STREAM=1');
		if (ops.includes('mp3.open')) flags.push('-DUVM_AUDIO_DECODE=1', '-DUVM_AUDIO_MP3=1');
		const result = spawnSync(clang, [
			'-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-S', '-emit-llvm', ...flags,
			'-I', dir, '-I', resolve('platforms/esp-idf/main'),
			...driver.halDirectories.flatMap(directory => ['-I', directory]),
			...selected.native.includeDirectories.flatMap(entry => ['-I', resolve(driver.baseDirectory, entry)]),
			join(dir, 'probe.c'), '-o', '-',
		], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};
	const output = compile('open', 'write', 'close');
	assert.match(output, /PCM write failed/);
	assert.doesNotMatch(output, /PCM read|audio gain failed|audio drain failed/);
	const duplex = compile('stream.open', 'read', 'gain', 'write', 'drain', 'close');
	assert.match(duplex, /PCM read allocation failed/);
	assert.match(duplex, /audio gain failed/);
	assert.match(duplex, /audio drain failed/);
	const encoded = compile('mp3.open', 'encoded.write', 'close');
	assert.match(encoded, /@uvm_audio_decode_write\(/);
	assert.doesNotMatch(encoded, /PCM write failed|PCM read|@uvm_audio_decode_(finish|volume|snapshot|pause)\(/);
	for (const [ir, bits] of [[output, '001'], [encoded, '000'], [duplex, '111']]) {
		for (const [index, op] of ['read', 'gain', 'write'].entries()) {
			const body = ir.match(new RegExp(`@accepts_${op}\\([^}]*\\}`))?.[0];
			assert.ok(body?.includes('ret i32 ' + bits[index]), body);
		}
	}
});
