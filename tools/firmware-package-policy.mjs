// SilicTS fixed AOT package validation boundary. Project license not selected.
import { crc32 } from '../compiler/bytecode.mjs';

/** Build tools fully verify the package before choosing either loader. */
export function firmwarePackageValidation(mode, bytes) {
	if (!['aot', 'vm'].includes(mode) || !Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.length > 8 * 1024 * 1024)
		throw new Error('Invalid firmware package validation inputs');
	return { version: 1, hardware: mode === 'aot' ? 'build-time' : 'load-time', packageBytes: bytes.length, packageCrc32: crc32(bytes) };
}

export function validateFirmwarePackageValidation(plan, mode, bytes) {
	const expected = firmwarePackageValidation(mode, bytes);
	if (!plan || Object.keys(plan).length !== Object.keys(expected).length ||
		Object.entries(expected).some(([key, value]) => plan[key] !== value))
		throw new Error('Firmware package validation plan disagrees with its mode or package bytes');
	return expected;
}

/** Dynamic-operation checks (for example validate_rmt) must stay linked. */
export function validateFirmwareHardwareValidatorSymbols(symbols, plan) {
	if (typeof symbols !== 'string' || !['build-time', 'load-time'].includes(plan?.hardware))
		throw new Error('Invalid firmware validation symbol inputs');
	const validators = [];
	for (const line of symbols.split(/\r?\n/)) {
		const match = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+(.+?)\s*$/.exec(line);
		if (!match) continue;
		const name = match[1];
		if (/uvm_runtime::(?:hardware::Hardware|board_policy::(?:BoardPolicy|DriverPolicy))>?::validate(?:_policy|_geometry)?(?:$|::|\.)/.test(name) ||
			/uvm_runtime::(?:peripherals|storage_config)::validate(?:$|::|\.)/.test(name)) validators.push(name);
	}
	if (plan.hardware === 'build-time' && validators.length)
		throw new Error(`Fixed AOT firmware retained build-time hardware validators: ${validators.join(', ')}`);
	return validators;
}
