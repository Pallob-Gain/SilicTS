// SilicTS fixed firmware build identity and link regression tests. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwarePackageValidation, validateFirmwarePackageValidation, validateFirmwareHardwareValidatorSymbols, validateFirmwareExecutionValidatorSymbols, validateFirmwareRuntimeExecution } from '../tools/firmware-package-policy.mjs';
import { crc32 } from '../compiler/bytecode.mjs';

test('fixed AOT plans cover the complete embedded input and cannot be applied to VM mode', () => {
	const bytes = Buffer.alloc(24, 17);
	const plan = firmwarePackageValidation('aot', bytes);
	assert.equal(plan.packageCrc32, crc32(bytes));
	assert.equal(plan.hardware, 'build-time');
	assert.deepEqual(validateFirmwarePackageValidation(plan, 'aot', bytes), plan);
	assert.throws(() => validateFirmwarePackageValidation(plan, 'vm', bytes), /validation plan/);
	for (const offset of [0, 15, 23]) {
		const changed = Buffer.from(bytes); changed[offset] ^= 1;
		assert.throws(() => validateFirmwarePackageValidation(plan, 'aot', changed), /validation plan/);
	}
	assert.throws(() => validateFirmwarePackageValidation({ ...plan, ignored: true }, 'aot', bytes), /validation plan/);
	assert.equal(firmwarePackageValidation('vm', bytes).hardware, 'load-time');
});

test('fixed AOT links omit arbitrary hardware validators while retaining operation checks', () => {
	const plan = { hardware: 'build-time' };
	const validators = [
		'<uvm_runtime::hardware::Hardware>::validate',
		'<uvm_runtime::board_policy::BoardPolicy>::validate_policy',
		'<uvm_runtime::board_policy::BoardPolicy>::validate::{closure#0}',
		'<uvm_runtime::board_policy::DriverPolicy>::validate_geometry',
		'uvm_runtime::peripherals::validate',
		'uvm_runtime::storage_config::validate::<closure>',
	];
	for (const name of validators) {
		const symbols = `42001000 t ${name}\n`;
		assert.throws(() => validateFirmwareHardwareValidatorSymbols(symbols, plan), /retained build-time hardware validators/);
		assert.deepEqual(validateFirmwareHardwareValidatorSymbols(symbols, { hardware: 'load-time' }), [name]);
	}
	assert.deepEqual(validateFirmwareHardwareValidatorSymbols([
		'42001000 t uvm_runtime::peripherals::validate_rmt',
		'42001000 t uvm_runtime::Package::from_fixed_aot_bytes_with_registries',
		'42001000 T uvm_display_open',
		'         U uvm_runtime::peripherals::validate',
	].join('\n'), plan), []);
});

test('execution plans preserve legacy firmware but reject weakened current metadata', () => {
	const bytes = Buffer.alloc(32, 29), plan = firmwarePackageValidation('aot', bytes);
	assert.equal(plan.version, 2);
	assert.equal(plan.execution, 'build-time');
	assert.equal(plan.executionMetadata, 'precomputed-sparse-v1');
	for (const changed of [{ execution: 'load-time' }, { executionMetadata: 'decoded' }, { version: 3 }])
		assert.throws(() => validateFirmwarePackageValidation({ ...plan, ...changed }, 'aot', bytes), /validation plan/);
	const legacy = { version: 1, hardware: plan.hardware, packageBytes: plan.packageBytes, packageCrc32: plan.packageCrc32 };
	assert.deepEqual(validateFirmwarePackageValidation(legacy, 'aot', bytes), legacy);
	assert.throws(() => validateFirmwarePackageValidation(legacy, 'vm', bytes), /validation plan/);
	assert.throws(() => validateFirmwarePackageValidation({ ...legacy, execution: 'build-time' }, 'aot', bytes), /validation plan/);
	const vm = firmwarePackageValidation('vm', bytes);
	assert.equal(vm.execution, 'load-time');
	assert.equal(vm.executionMetadata, 'decoded');
});

test('fixed execution links omit general proof work without rejecting live guards', () => {
	for (const name of ['prepare_handlers', 'verify_function_full', 'verify_binding_calls', 'aot::fingerprint']) {
		const symbols = `42001000 t uvm_runtime::${name}\n`;
		assert.throws(() => validateFirmwareExecutionValidatorSymbols(symbols, { execution: 'build-time' }), /retained build-time execution validators/);
		assert.deepEqual(validateFirmwareExecutionValidatorSymbols(symbols, { execution: 'load-time' }), [`uvm_runtime::${name}`]);
	}
	assert.deepEqual(validateFirmwareExecutionValidatorSymbols([
		'42001000 t uvm_runtime::Package::from_fixed_aot_execution_with_registries',
		'42001000 t uvm_runtime::aot::CompiledProgram::validate',
		'42001000 t uvm_runtime::prepare_handlers_live_check',
		'         U uvm_runtime::verify_function_full',
	].join('\n'), { execution: 'build-time' }), []);
});

test('native-only firmware omits interpreter dispatch while VM firmware retains it', () => {
	const interpreter = '42000000 t uvm_runtime::execution::Machine::interpret\n';
	assert.throws(() => validateFirmwareRuntimeExecution('native-only', 'aot', interpreter), /interpreter dispatch/);
	assert.equal(validateFirmwareRuntimeExecution('interpreter', 'vm', interpreter), 'interpreter');
	assert.equal(validateFirmwareRuntimeExecution('native-only', 'aot', '42000000 T uvm_aot_fn_0'), 'native-only');
	assert.throws(() => validateFirmwareRuntimeExecution('native-only', 'vm', ''), /execution policy/);
});
