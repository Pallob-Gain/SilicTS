// SilicTS conservative C++ runtime selection. Project license not selected.
// TypeScript exceptions use the portable runtime, not C++ exception unwinding.
export function firmwareCxxPolicy({ nativeLibraries = [], driverPackages = [], arduino = false } = {}) {
	if (!Array.isArray(nativeLibraries) || !Array.isArray(driverPackages) || typeof arduino !== 'boolean')
		throw new Error('Invalid C++ dependency selection');
	// Existing integrations have no explicit C++ runtime requirements. Preserve
	// their former behavior, even for adapters exposing a C entry point.
	const requiresCxx = driverPackages.some(item => {
		const native = item.native ?? item.driver?.platforms?.esp32s3 ?? item.manifest?.platforms?.esp32s3;
		const claim = native?.cxxRuntime;
		if (claim === undefined) return true;
		if (!claim || Object.keys(claim).length !== 2 || typeof claim.exceptions !== 'boolean' || typeof claim.rtti !== 'boolean')
			throw new Error('Invalid native driver C++ runtime declaration');
		return claim.exceptions || claim.rtti;
	});
	const enabled = arduino || nativeLibraries.length > 0 || requiresCxx;
	return { version: 1, exceptions: enabled, rtti: enabled };
}

export function firmwareCxxSdkconfig(policy) {
	if (policy?.version !== 1 || typeof policy.exceptions !== 'boolean' || typeof policy.rtti !== 'boolean')
		throw new Error('Invalid C++ runtime policy');
	return `CONFIG_COMPILER_CXX_EXCEPTIONS=${policy.exceptions ? 'y' : 'n'}\nCONFIG_COMPILER_CXX_RTTI=${policy.rtti ? 'y' : 'n'}\n`;
}

export function validateFirmwareCxxConfig(config, policy, dependencies) {
	const expected = firmwareCxxPolicy(dependencies);
	if (!policy || Object.keys(policy).length !== 3 || Object.entries(expected).some(([key, value]) => policy[key] !== value))
		throw new Error('C++ runtime policy disagrees with native dependencies');
	if (Boolean(config.COMPILER_CXX_EXCEPTIONS) !== expected.exceptions || Boolean(config.COMPILER_CXX_RTTI) !== expected.rtti)
		throw new Error('Resolved C++ runtime configuration disagrees with native dependencies');
	return expected;
}
