// SilicTS firmware font validation policy regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFirmwareFontValidation, validateFirmwareFontValidatorSymbols, validateFirmwareFontCacheBytes } from '../tools/firmware-font-policy.mjs';

const fonts = [{ id: 0, format: 'ttf', byteLength: 100, crc32: 123, storage: 'embedded', offset: 200 }];
const fixed = { mode: 'aot', fonts, fontValidation: 'build-time', packageValidation: { hardware: 'build-time' } };

test('packaged fonts require validation policy matching execution mode and fixed provenance', () => {
	assert.equal(validateFirmwareFontValidation(fixed, { fonts }), 'build-time');
	assert.equal(validateFirmwareFontValidation({ mode: 'vm', fonts, fontValidation: 'load-time' }, { fonts }), 'load-time');
	for (const changed of [
		{ fontValidation: undefined }, { fontValidation: 'load-time' }, { packageValidation: undefined },
		{ packageValidation: { hardware: 'load-time' } }, { fonts: [] }, { fonts: [{ ...fonts[0], crc32: 124 }] },
		{ mode: 'other' },
	]) assert.throws(() => validateFirmwareFontValidation({ ...fixed, ...changed }, { fonts }), /font|mode|package/i);
	assert.throws(() => validateFirmwareFontValidation({ mode: 'vm', fonts, fontValidation: 'build-time' }, { fonts }), /execution mode/);
});

test('manifests without packaged fonts still declare their validation policy', () => {
	assert.throws(() => validateFirmwareFontValidation({ mode: 'aot' }, {}), /execution mode/);
	assert.throws(() => validateFirmwareFontValidation({ mode: 'vm' }, { fonts: [] }), /execution mode/);
	assert.equal(validateFirmwareFontValidation({ ...fixed, fonts: [] }, { fonts: [] }), 'build-time');
	assert.equal(validateFirmwareFontValidation({ mode: 'vm', fonts: [], fontValidation: 'load-time' }, { fonts: [] }), 'load-time');
});

test('font cache metadata is bounded and cannot reserve cache in headless firmware', () => {
	for (const bytes of [0, 8192, 65536])
		assert.equal(validateFirmwareFontCacheBytes(bytes, { gui: true }), bytes);
	assert.equal(validateFirmwareFontCacheBytes(0, { gui: false }), 0);
	for (const bytes of [undefined, -1, 65537, 1.5, null, '8192', NaN, Infinity])
		assert.throws(() => validateFirmwareFontCacheBytes(bytes, { gui: true }), /integer/);
	assert.throws(() => validateFirmwareFontCacheBytes(8192, { gui: false }), /Headless/);
	assert.throws(() => validateFirmwareFontCacheBytes(8192, undefined), /verified GUI/);
});

test('fixed images reject linked general font scans while retaining native text rendering', () => {
	for (const name of [
		'uvm_runtime::font_validation::validate_true_type',
		'uvm_runtime::font_validation::glyph',
		'uvm_runtime::font_validation::gpos::h1234',
		'uvm_runtime::font_validation::Data::range [clone .constprop.0]',
		'<uvm_runtime::font_validation::Data>::range',
		'<uvm_runtime::font_validation::Glyph as core::ops::function::FnOnce>::call_once',
	]) {
		const symbols = `42000000 t ${name}\n`;
		assert.throws(() => validateFirmwareFontValidatorSymbols(symbols, 'build-time'), /retained build-time font validators/);
		assert.deepEqual(validateFirmwareFontValidatorSymbols(symbols, 'load-time'), [name]);
	}
	const native = ['stbtt_GetGlyphShape', 'stbtt_FindGlyphIndex', 'lv_tiny_ttf_create_data',
		'uvm_runtime::fonts::<impl uvm_runtime::assets::Assets>::font_bytes', 'uvm_runtime::crc32']
		.map(name => `42000000 T ${name}`).join('\n');
	assert.deepEqual(validateFirmwareFontValidatorSymbols(native, 'build-time'), []);
});

test('identically folded allocation aliases do not imply that font scans remain linked', () => {
	const symbols = [
		'420db014 T <alloc::raw_vec::RawVec<uvm_runtime::font_validation::Component>>::new',
		'420db014 T <alloc::raw_vec::RawVec<f64>>::new',
		'42046ff4 T <alloc::raw_vec::RawVec<uvm_runtime::font_validation::Glyph>>::grow_one',
		'42046ff4 T <alloc::raw_vec::RawVec<uvm_runtime::State>>::grow_one',
		'420db740 T <alloc::vec::Vec<uvm_runtime::font_validation::Shape> as core::ops::drop::Drop>::drop',
		'420db740 T <alloc::vec::Vec<bool> as core::ops::drop::Drop>::drop',
	].join('\n');
	assert.deepEqual(validateFirmwareFontValidatorSymbols(symbols, 'build-time'), []);
	assert.throws(() => validateFirmwareFontValidatorSymbols(`${symbols}\n420db014 T uvm_runtime::font_validation::glyph`, 'build-time'), /retained build-time font validators/);
});
