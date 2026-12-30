// SilicTS synchronous native callback firmware selection. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareCargoSelection, firmwareOwnerTurn } from '../tools/firmware-features.mjs';
import { firmwareNativeCallbacks, validateFirmwareNativeCallbacks } from '../tools/firmware-native-callbacks.mjs';

const registry = [
	'scope.plain\t3\tscope\ti32\ti32\t2',
	'scope.map\t3\tscope\ti32,callback_i32_i32\ti32\t2',
	'scope.each\t3\tscope\tcallback_i32_void\tvoid\t2',
].join('\r\n') + '\r\n';
const symbol = '42001ab0 T uvm_native_callback_i32\r\n';
const make = name => ({ application: { display: null, touch: null }, valueOperations: [], languageFeatures: [],
	nativeImports: name ? [{ name, version: 3 }] : [] });

for (const mode of ['vm', 'aot']) test(mode + ' selects callback support only for a matching import', () => {
	for (const name of [undefined, 'scope.plain', 'scope.map', 'scope.each']) {
		const description = make(name);
		const lowering = mode === 'aot' ? { aotAbiVersion: 10 } : undefined;
		const nativeLibraries = name ? ['scope'] : [];
		const ownerTurn = firmwareOwnerTurn(lowering, description, nativeLibraries, false);
		const { cargoFeatures, nativeCallbacks } = firmwareCargoSelection({
			mode, description, nativeRegistry: registry, nativeLibraries, lowering, ownerTurn,
		});
		const expected = name === 'scope.map' || name === 'scope.each';
		assert.equal(cargoFeatures.includes('native-callbacks'), expected);
		assert.equal(Boolean(nativeCallbacks), expected);
		const manifest = { nativeCallbacks };
		const linked = registry.split('\r\n').filter(row => row.startsWith(name + '\t')).join('\n');
		assert.throws(() => validateFirmwareNativeCallbacks(manifest, description, registry, expected ? symbol : ''), /Unused native callback in firmware registry/);
		validateFirmwareNativeCallbacks(manifest, description, linked, expected ? symbol : '');
		assert.throws(() => validateFirmwareNativeCallbacks(manifest, description, linked, expected ? '' : symbol),
			expected ? /Missing native callback/ : /Unused native callback/);
		if (expected) {
			assert.equal(nativeCallbacks.bindings.length, 1);
			assert.equal(nativeCallbacks.bindings[0].name, name);
			assert.throws(() => validateFirmwareNativeCallbacks({}, description, registry, symbol), /selection disagrees/);
			assert.throws(() => validateFirmwareNativeCallbacks(manifest, make('scope.plain'), registry, symbol), /selection disagrees/);
		}
	}
});

test('verification detects callback-only helpers even if the bridge itself is missing', () => {
	for (const helper of [
		'uvm_runtime::native::valid_callback_signature',
		'<uvm_runtime::execution::Machine>::call_with_callback',
		'long uvm_library_cbprobe_detail::invoke_callback<long, long>(long, void*)',
	]) assert.throws(() => validateFirmwareNativeCallbacks({}, make(), '', '420572a4 t ' + helper), /Unused native callback adapter/);
	validateFirmwareNativeCallbacks({}, make(), '', '42001acc T alloc_failed_callback');
});

test('ABI2 version, argument order and callback type must match the trusted binding', () => {
	const { nativeImports } = make('scope.map');
	for (const bad of [
		registry.replace('scope.map\t3', 'scope.map\t4'),
		registry.replace('callback_i32_i32\ti32\t2', 'callback_i32_i32\ti32\t1'),
		registry.replace('i32,callback_i32_i32', 'callback_i32_i32,i32'),
		registry.replace('i32,callback_i32_i32', 'callback_i32_void,callback_i32_i32'),
		registry.replace('callback_i32_i32', 'callback_other'),
		registry.replace('callback_i32_i32\ti32', 'i32\tcallback_i32_i32'),
	]) assert.throws(() => firmwareNativeCallbacks(nativeImports, bad), /Invalid native callback/);
});
