// SilicTS C++ dependency selection regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareCxxPolicy, firmwareCxxSdkconfig, validateFirmwareCxxConfig, validateFirmwareCxxSymbols } from '../tools/firmware-cxx.mjs';
import { nativeDriver, driverSnapshot } from '../hardware/drivers.mjs';
import { mergeFirmwareSdkconfig } from '../tools/firmware-config.mjs';

test('unneeded C++ runtime is removed while undeclared native requirements stay conservative', () => {
	const none = firmwareCxxPolicy();
	assert.deepEqual(none, { version: 1, exceptions: false, rtti: false });
	assert.deepEqual(validateFirmwareCxxConfig({}, none, {}), none);
	for (const dependencies of [{ nativeLibraries: ['example'] }, { arduino: true }, { driverPackages: [{ id: 'custom-c-adapter' }] }]) {
		const policy = firmwareCxxPolicy(dependencies);
		assert.equal(policy.exceptions, true);
		assert.equal(policy.rtti, true);
		assert.throws(() => validateFirmwareCxxConfig({}, policy, dependencies), /configuration disagrees/);
		assert.throws(() => validateFirmwareCxxConfig({}, none, dependencies), /policy disagrees/);
		assert.deepEqual(validateFirmwareCxxConfig({ COMPILER_CXX_EXCEPTIONS: true, COMPILER_CXX_RTTI: true }, policy, dependencies), policy);
	}
	assert.throws(() => validateFirmwareCxxConfig({ COMPILER_CXX_EXCEPTIONS: true }, none, {}), /configuration disagrees/);
});

test('changing native dependencies replaces both previously enabled and disabled C++ configuration', () => {
	let defaults = 'CONFIG_COMPILER_CXX_EXCEPTIONS=y\nCONFIG_COMPILER_CXX_RTTI=y\nCONFIG_UNRELATED=7\n';
	defaults = mergeFirmwareSdkconfig(defaults, firmwareCxxSdkconfig(firmwareCxxPolicy()));
	assert.match(defaults, /^CONFIG_COMPILER_CXX_EXCEPTIONS=n$/m);
	assert.match(defaults, /^CONFIG_COMPILER_CXX_RTTI=n$/m);
	defaults = mergeFirmwareSdkconfig(defaults, firmwareCxxSdkconfig(firmwareCxxPolicy({ nativeLibraries: ['legacy'] })));
	assert.match(defaults, /^CONFIG_COMPILER_CXX_EXCEPTIONS=y$/m);
	assert.match(defaults, /^CONFIG_COMPILER_CXX_RTTI=y$/m);
	assert.equal((defaults.match(/CONFIG_COMPILER_CXX_EXCEPTIONS=/g) ?? []).length, 1);
	assert.match(defaults, /^CONFIG_UNRELATED=7$/m);
});

test('C-only display and touch drivers turn the C++ runtime off unless Canvas2D or native code needs it', () => {
	const drivers = [['display', 'ili9341'], ['display', 'st7789'], ['display', 'gc9a01'], ['touch', 'ft6336g'], ['touch', 'cst816s']]
		.map(([kind, id]) => nativeDriver(kind, id));
	for (const driver of drivers) assert.deepEqual(firmwareCxxPolicy({ driverPackages: [driver] }), { version: 1, exceptions: false, rtti: false }, driver.driver.id);
	const gui = firmwareCxxPolicy({ driverPackages: drivers.slice(0, 1).concat(drivers.slice(3, 4)) });
	assert.equal(gui.exceptions, false);
	assert.deepEqual(validateFirmwareCxxConfig({}, gui, { driverPackages: drivers }), gui);
	// ThorVG has no C++ runtime declaration yet, so Canvas2D keeps the runtime.
	const canvas = firmwareCxxPolicy({ driverPackages: drivers, canvas2d: true });
	assert.equal(canvas.exceptions, true);
	assert.throws(() => validateFirmwareCxxConfig({}, gui, { driverPackages: drivers, canvas2d: true }), /policy disagrees/);
	assert.throws(() => firmwareCxxPolicy({ canvas2d: 'yes' }), /Invalid C\+\+ dependency/);
	// Linked evidence: exceptions off links no unwinder personality.
	const personality = '42000000 T __gxx_personality_v0\n', unwind = '42000010 T _Unwind_RaiseException\n';
	assert.deepEqual(validateFirmwareCxxSymbols('42000000 T __cxa_begin_catch\n', gui), { exceptionRuntimeLinked: false });
	for (const symbol of [personality, unwind]) assert.throws(() => validateFirmwareCxxSymbols(symbol, gui), /without C\+\+ exceptions linked/);
	assert.deepEqual(validateFirmwareCxxSymbols(personality + unwind, canvas), { exceptionRuntimeLinked: true });
	assert.deepEqual(validateFirmwareCxxSymbols('42000000 T __wrap___gxx_personality_v0\n', gui), { exceptionRuntimeLinked: false });
});

test('undeclared drivers take C++ runtime needs from their sources, so built-in manifests and identities stay unchanged', () => {
	// A driver identity hashes its whole manifest and every compiled package
	// embeds it, so a declaration added to a built-in manifest would force
	// every GUI package to be rebuilt. The built-in C drivers declare nothing.
	for (const [kind, id] of [['display', 'ili9341'], ['display', 'st7789'], ['display', 'gc9a01'], ['touch', 'ft6336g'], ['touch', 'cst816s']]) {
		const selected = nativeDriver(kind, id);
		assert.equal(selected.native.cxxRuntime, undefined, id);
		assert.equal(firmwareCxxPolicy({ driverPackages: [selected] }).exceptions, false, id);
		// verify-firmware reads the frozen snapshot recorded in firmware.json.
		assert.equal(firmwareCxxPolicy({ driverPackages: [driverSnapshot(selected.driver)] }).exceptions, false, id);
	}
	const off = { version: 1, exceptions: false, rtti: false }, on = { version: 1, exceptions: true, rtti: true };
	const driver = native => ({ native });
	assert.deepEqual(firmwareCxxPolicy({ driverPackages: [driver({ sources: [] })] }), off);
	assert.deepEqual(firmwareCxxPolicy({ driverPackages: [driver({ sources: ['a.c', '../main/b.c'] })] }), off);
	for (const sources of [['a.cpp'], ['a.c', 'b.cc'], ['a.C'], ['a.c', 'b.S'], ['a.cxx'], [7], undefined])
		assert.deepEqual(firmwareCxxPolicy({ driverPackages: [driver({ sources })] }), on, JSON.stringify(sources));
	assert.deepEqual(firmwareCxxPolicy({ driverPackages: [driver({ sources: ['a.c'] }), driver({ sources: ['b.cpp'] })] }), on);
	// An explicit declaration wins in both directions.
	assert.deepEqual(firmwareCxxPolicy({ driverPackages: [driver({ sources: ['a.cpp'], cxxRuntime: { exceptions: false, rtti: false } })] }), off);
	assert.deepEqual(firmwareCxxPolicy({ driverPackages: [driver({ sources: ['a.c'], cxxRuntime: { exceptions: false, rtti: true } })] }), on);
	assert.throws(() => firmwareCxxPolicy({ driverPackages: [driver({ sources: ['a.c'], cxxRuntime: { exceptions: false } })] }), /Invalid native driver/);
	// The snapshot shape follows the same rule.
	assert.deepEqual(firmwareCxxPolicy({ driverPackages: [{ manifest: { platforms: { esp32s3: { sources: ['x.cpp'] } } } }] }), on);
	assert.deepEqual(firmwareCxxPolicy({ driverPackages: [{ manifest: { platforms: { esp32s3: { sources: ['x.c'] } } } }] }), off);
});
