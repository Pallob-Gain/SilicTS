// SilicTS immutable selected audio configuration. Project license not selected.
import { canPruneBridge } from '../compiler/libraries.mjs';
import { nativeDriverPlatform } from '../hardware/drivers.mjs';
import { isDeepStrictEqual } from 'node:util';
import { NATIVE_BINDINGS as audioBindings } from '../sdk/audio/bindings.mjs';

const prefix = 'silicts.audio.';
// Only the worker operations in platforms/esp-idf/src/audio.rs have C codes.
// isSimulated is synchronous and never goes through the queue.
const workerOperations = new Set([
	'open', 'read', 'write', 'volume', 'close', 'drain', 'gain', 'mp3.open', 'aac.open',
	'encoded.write', 'encoded.finish', 'encoded.info', 'encoded.pause', 'stream.open',
]);

function closedAudio({ mode = 'aot', nativeLibraries = [], nativeLibraryNeeds, arduino = false } = {}) {
	return mode === 'aot' && canPruneBridge('silicts-audio', nativeLibraries, nativeLibraryNeeds, arduino);
}

export function firmwareAudioSelection(description, options) {
	// A direct worker call may use an operation absent from the SDK imports.
	if (!closedAudio(options) || !Array.isArray(description.nativeImports)) return null;
	const operations = new Set();
	let linked = false;
	for (const binding of description.nativeImports) {
		if (typeof binding?.name !== 'string') return null;
		const { name, version } = binding;
		if (!name.startsWith(prefix)) continue;
		if (!audioBindings.some(item => item.id === name && item.version === version)) return null;
		linked = true;
		const operation = name.slice(prefix.length);
		if (operation === 'isSimulated') continue;
		if (!workerOperations.has(operation)) return null;
		operations.add(operation);
	}
	return linked ? { version: 1, operations: [...operations].sort() } : null;
}

export function validateFirmwareAudioSelection(selection, description, options, header, driverSnapshots) {
	const expected = firmwareAudioSelection(description, options);
	if (!isDeepStrictEqual(selection, expected)) throw new Error('Audio operation selection disagrees with the verified package');
	if (description.nativeImports?.some(binding => binding.name.startsWith(prefix))) {
		const driver = driverSnapshots?.find(item => item.kind === 'audio')?.manifest;
		const native = nativeDriverPlatform(driver, description.application?.chip);
		if (!native || header !== firmwareAudioHeader(description.application.audio, { driver, native }, expected, options))
			throw new Error('Generated audio configuration disagrees with the verified driver and operations');
	}
	return expected;
}

// These are hints for driver packages that implement optional entry points.
// Keep the board wiring intact. Only the driver knows which clocks, pins
// and power paths are shared. A driver that ignores a hint remains correct.
export function firmwareAudioDriverDefines(audio, selection) {
	const operations = selection?.operations;
	if (!operations) return [];
	const defines = [];
	if (audio.i2s.dataOut != null && audio.i2s.dataOut >= 0 && !operations.includes('read')
		&& operations.some(op => op === 'open' || op.endsWith('.open'))) defines.push('UVM_AUDIO_OMIT_CAPTURE=1');
	if (!operations.includes('gain')) defines.push('UVM_AUDIO_OMIT_GAIN=1');
	return defines;
}

export function validateFirmwareAudioDriverDefines(audio, selection, cmake) {
	const expected = firmwareAudioDriverDefines(audio, selection);
	const actual = Array.from(cmake.matchAll(/"(UVM_AUDIO_OMIT_[^"]+)"/g), match => match[1]);
	if (!isDeepStrictEqual(expected, actual)) throw new Error('Audio driver options disagree with the verified package');
}

export function firmwareAudioHeader(audio, selected, selection, options) {
	if (!audio || !selected || selected.driver.id !== audio.driver || selected.native.interface !== 'i2s-codec-v1') throw new Error('Missing selected audio driver');
	const c = audio.control, i = audio.i2s;
	for (const signal of selected.native.requiredSignals ?? []) if (i[signal] == null) throw new Error(`Selected audio driver requires ${signal}`);
	let operations = '';
	if (selection != null && closedAudio(options)) {
		if (selection.version !== 1 || !Array.isArray(selection.operations) ||
			!isDeepStrictEqual(selection.operations, [...workerOperations].filter(op => selection.operations.includes(op)).sort()))
			throw new Error('Invalid native audio operation selection');
		const flags = selection.operations.map(op => `(1u << AUDIO_${op.replaceAll('.', '_').toUpperCase()})`);
		operations = `#define UVM_AUDIO_OPERATIONS (${flags.join(' | ') || '0u'})\n`;
	}
	const fields = { port:i.port, control_port:c.port, control_hz:c.frequencyHz, address:c.address,
		mclk:i.mclk ?? -1,bclk:i.bclk,ws:i.ws,data_out:i.dataOut ?? -1,data_in:i.dataIn ?? -1,
		sda:c.sda,scl:c.scl,amplifier_pin:audio.amplifier?.pin ?? -1,amplifier_active_low:audio.amplifier?.activeLevel === 0 ? 'true':'false' };
	return '#pragma once\n#include "uvm_audio_driver.h"\n' + selected.native.headers.map(header => `#include "${header}"\n`).join('')
		+ (selected.native.headers.length ? '' : `#ifdef __cplusplus\nextern "C"\n#endif\nconst uvm_audio_driver *${selected.native.factory}(void);\n`)
		+ `#define UVM_AUDIO_SELECTED_DRIVER ${selected.native.factory}\n`
		+ operations
		+ 'static const uvm_audio_config uvm_audio_board = {\n'
		+ Object.entries(fields).map(([key,value]) => ` .${key} = ${value},\n`).join('') + '};\n';
}
