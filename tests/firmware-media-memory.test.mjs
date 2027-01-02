// SilicTS media memory selection at compile and link time. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { openH264MemoryOptions, validateVideoDecoderSymbols } from '../tools/firmware-video.mjs';

test('internal OpenH264 uses the pinned allocator malloc path in the allocator source only', () => {
	const allocator = 'C:\\path with spaces\\codec\\common\\src\\memory_align.cpp';
	const quote = file => '"' + file.replaceAll('\\', '/') + '"';
	const dependency = { sources: ['/codec/decoder/core/src/decoder.cpp', allocator] };
	assert.equal(openH264MemoryOptions(dependency, quote),
		'set_property(SOURCE ' + quote(allocator) + ' APPEND PROPERTY COMPILE_OPTIONS -UESP_PLATFORM)\n');
	for (const sources of [[], ['memory_align.cpp'], [allocator, allocator]])
		assert.throws(() => openH264MemoryOptions({ sources }, quote), /one pinned OpenH264 allocator/);
});

test('P4 hardware JPEG keeps the SPIRAM-only allocator out of internal-RAM firmware', () => {
	const jpeg = { version: 1, jpeg: true, backend: 'esp_driver_jpeg-hardware' };
	const internal = { internalOnly: true };
	const engine = 'T jpeg_new_decoder_engine\nT jpeg_decoder_process\nT jpeg_del_decoder_engine\n';
	const external = engine + 'T jpeg_alloc_decoder_mem\n';
	assert.equal(validateVideoDecoderSymbols(engine, jpeg, internal), true);
	assert.equal(validateVideoDecoderSymbols(external, jpeg), true);
	assert.throws(() => validateVideoDecoderSymbols(engine, jpeg), /jpeg_alloc_decoder_mem/);
	assert.throws(() => validateVideoDecoderSymbols(external, jpeg, internal), /jpeg_alloc_decoder_mem/);
	assert.throws(() => validateVideoDecoderSymbols('', jpeg, internal), /jpeg_new_decoder_engine/);
});
