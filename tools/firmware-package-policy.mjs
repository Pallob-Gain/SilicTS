// SilicTS fixed AOT package validation boundary. Project license not selected.
import { crc32 } from '../compiler/bytecode.mjs';

/** Build tools fully verify the package before choosing either loader. */
export function firmwarePackageValidation(mode, bytes) {
	if (!['aot', 'vm'].includes(mode) || !Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.length > 8 * 1024 * 1024)
		throw new Error('Invalid firmware package validation inputs');
	return { version: 2, hardware: mode === 'aot' ? 'build-time' : 'load-time',
		execution: mode === 'aot' ? 'build-time' : 'load-time',
		executionMetadata: mode === 'aot' ? 'precomputed-sparse-v1' : 'decoded',
		packageBytes: bytes.length, packageCrc32: crc32(bytes) };
}

export function validateFirmwarePackageValidation(plan, mode, bytes) {
	let expected = firmwarePackageValidation(mode, bytes);
	// Previously built firmware retains its original, narrower validation policy.
	if (plan?.version === 1) {
		const { hardware, packageBytes, packageCrc32 } = expected;
		expected = { version: 1, hardware, packageBytes, packageCrc32 };
	}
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

/** Fixed execution tables replace general bytecode proof and exception preparation. */
export function validateFirmwareExecutionValidatorSymbols(symbols, plan) {
	if (typeof symbols !== 'string' || !['build-time', 'load-time'].includes(plan?.execution))
		throw new Error('Invalid firmware execution validation symbol inputs');
	const validators = [];
	for (const line of symbols.split(/\r?\n/)) {
		const match = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+(.+?)\s*$/.exec(line);
		if (match && /^<?uvm_runtime::(?:prepare_handlers|verify_function(?:_full|_with_hardware)?|verify_binding(?:_calls|_for)?|aot::fingerprint)(?:$|::|\.)/.test(match[1]))
			validators.push(match[1]);
	}
	if (plan.execution === 'build-time' && validators.length)
		throw new Error(`Fixed AOT firmware retained build-time execution validators: ${validators.join(', ')}`);
	return validators;
}

export function validateFirmwareRuntimeExecution(policy, mode, symbols) {
	if (policy !== (mode === 'aot' ? 'native-only' : mode === 'vm' ? 'interpreter' : null))
		throw new Error('Firmware runtime execution policy disagrees with its mode');
	if (policy === 'native-only' && /^\s*[0-9a-fA-F]+\s+[TtWw]\s+<?uvm_runtime::execution::Machine>?::interpret(?:$|::|\.)/m.test(symbols))
		throw new Error('Native firmware retained the interpreter dispatch loop');
	return policy;
}
