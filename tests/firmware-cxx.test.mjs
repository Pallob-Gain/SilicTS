// SilicTS C++ dependency selection regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareCxxPolicy, firmwareCxxSdkconfig, validateFirmwareCxxConfig } from '../tools/firmware-cxx.mjs';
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
