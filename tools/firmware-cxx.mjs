// SilicTS conservative C++ runtime selection. Project license not selected.
// TypeScript exceptions use the portable runtime, not C++ exception unwinding.
// A driver's C++ runtime needs come from an explicit `cxxRuntime` declaration
// in the selected platform of driver.json, or else from its sources: a driver
// whose translation units are all C (`.c`) cannot throw, catch or inspect C++
// types. Its declared headers are included only by its own C sources and the
// C adapter (uvm_platform.c), and the ESP-IDF components it requires already
// build with exceptions and RTTI off. Deriving this keeps built-in driver
// manifests, and so their identities and the packages that embed them,
// unchanged. Any other source (C++, assembly) or a missing source list keeps
// both enabled. Canvas2D links the pinned ThorVG rasterizer, which has no
// declaration yet, so it keeps them too.
import { nativeDriverPlatform } from '../hardware/drivers.mjs';

function driverNeedsCxx(item, chip) {
	const driver = item.driver ?? item.manifest;
	const native = driver ? nativeDriverPlatform(driver, chip) : item.native;
	const claim = native?.cxxRuntime;
	if (claim === undefined)
		return !Array.isArray(native?.sources) || !native.sources.every(source => typeof source === 'string' && /\.c$/.test(source));
	if (!claim || Object.keys(claim).length !== 2 || typeof claim.exceptions !== 'boolean' || typeof claim.rtti !== 'boolean')
		throw new Error('Invalid native driver C++ runtime declaration');
	return claim.exceptions || claim.rtti;
}

export function firmwareCxxPolicy({ chip, nativeLibraries = [], driverPackages = [], arduino = false, canvas2d = false } = {}) {
	if (!Array.isArray(nativeLibraries) || !Array.isArray(driverPackages) || typeof arduino !== 'boolean' || typeof canvas2d !== 'boolean')
		throw new Error('Invalid C++ dependency selection');
	const requiresCxx = driverPackages.some(item => driverNeedsCxx(item, chip));
	const enabled = arduino || canvas2d || nativeLibraries.length > 0 || requiresCxx;
	return { version: 1, exceptions: enabled, rtti: enabled };
}

export function firmwareCxxSdkconfig(policy) {
	if (policy?.version !== 1 || typeof policy.exceptions !== 'boolean' || typeof policy.rtti !== 'boolean')
		throw new Error('Invalid C++ runtime policy');
	return `CONFIG_COMPILER_CXX_EXCEPTIONS=${policy.exceptions ? 'y' : 'n'}\nCONFIG_COMPILER_CXX_RTTI=${policy.rtti ? 'y' : 'n'}\n`;
}

// C++ exception support links the unwinder personality; with exceptions off
// ESP-IDF wraps it with an aborting stub, so neither symbol may be defined.
export function validateFirmwareCxxSymbols(symbols, policy) {
	const linked = ['__gxx_personality_v0', '_Unwind_RaiseException']
		.filter(name => new RegExp(`^\\s*[0-9a-fA-F]+\\s+[TtWw]\\s+${name}\\s*$`, 'm').test(symbols));
	if (!policy.exceptions && linked.length) throw new Error(`Firmware without C++ exceptions linked ${linked[0]}`);
	return { exceptionRuntimeLinked: linked.length > 0 };
}

export function validateFirmwareCxxConfig(config, policy, dependencies) {
	const expected = firmwareCxxPolicy(dependencies);
	if (!policy || Object.keys(policy).length !== 3 || Object.entries(expected).some(([key, value]) => policy[key] !== value))
		throw new Error('C++ runtime policy disagrees with native dependencies');
	if (Boolean(config.COMPILER_CXX_EXCEPTIONS) !== expected.exceptions || Boolean(config.COMPILER_CXX_RTTI) !== expected.rtti)
		throw new Error('Resolved C++ runtime configuration disagrees with native dependencies');
	return expected;
}
